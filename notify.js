'use strict';

// Hidden marker embedded in each notice. One notice is posted per PR head SHA, so a new push
// that again needs approval gets a new notice, but repeated scheduled runs do not.
const MARKER_PREFIX = '<!-- awaiting-ci-approval: ';

// GitHub owner and repository names: letters, digits, '_', '.', or '-'.
const REPOSITORY_PATTERN = /^([\w.-]+)\/([\w.-]+)$/;

function parseInputs({ repository, dryRun }) {
  const match = REPOSITORY_PATTERN.exec((repository ?? '').trim());
  if (!match) {
    throw new Error(`Invalid repository input: "${repository}". Expected "owner/repo".`);
  }
  const flag = (dryRun ?? '').trim().toLowerCase();
  if (flag !== 'true' && flag !== 'false') {
    throw new Error(`Invalid dry-run input: "${dryRun}". Expected "true" or "false".`);
  }
  return { owner: match[1], repo: match[2], dryRun: flag === 'true' };
}

async function notifyAwaitingApproval({ github, core }, { owner, repo, dryRun }) {
  // 1. Index open PRs by head SHA. Several PRs can share a head commit.
  const openPRs = await github.paginate(github.rest.pulls.list, {
    owner,
    repo,
    state: 'open',
    per_page: 100,
  });
  const prsBySha = new Map();
  for (const pr of openPRs) {
    if (!prsBySha.has(pr.head.sha)) {
      prsBySha.set(pr.head.sha, []);
    }
    prsBySha.get(pr.head.sha).push(pr);
  }
  if (prsBySha.size === 0) {
    core.info(`No open PRs in ${owner}/${repo}.`);
    return;
  }

  // 2. Find runs waiting for maintainer approval (e.g. from first-time fork contributors).
  // This list is repo-wide and also holds runs for closed PRs and superseded commits, so keep
  // only runs whose head SHA is the current head of an open PR. Matching by SHA also covers
  // fork PRs, whose runs have an empty `pull_requests` field.
  const awaitingRuns = await github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
    owner,
    repo,
    status: 'action_required',
    per_page: 100,
  });
  const pendingByPr = new Map();
  for (const run of awaitingRuns) {
    for (const pr of prsBySha.get(run.head_sha) ?? []) {
      if (!pendingByPr.has(pr.number)) {
        pendingByPr.set(pr.number, { pr, runs: [] });
      }
      pendingByPr.get(pr.number).runs.push(run);
    }
  }
  if (pendingByPr.size === 0) {
    core.info(`No open PRs in ${owner}/${repo} have workflows awaiting approval.`);
    return;
  }

  // 3. Post one notice per PR head SHA, listing every awaiting run.
  for (const { pr, runs } of pendingByPr.values()) {
    const marker = `${MARKER_PREFIX}${pr.head.sha} -->`;
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: pr.number,
      per_page: 100,
    });
    if (comments.some((c) => c.body?.includes(marker))) {
      core.info(`${owner}/${repo}#${pr.number} already notified for ${pr.head.sha}.`);
      continue;
    }

    const runLinks = runs.map((r) => `- [${r.name}](${r.html_url})`).join('\n');
    if (dryRun) {
      core.info(`[DRY RUN] Would comment on ${owner}/${repo}#${pr.number} for ${pr.head.sha}:\n${runLinks}`);
      continue;
    }

    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: pr.number,
      body: [
        `⏳ One or more CI workflows are awaiting maintainer approval for commit \`${pr.head.sha.slice(0, 7)}\`:`,
        '',
        runLinks,
        '',
        'A maintainer can review the diff and click **Approve and run** on the PR Checks / Conversation tab.',
        marker,
      ].join('\n'),
    });
    core.info(`Notified ${owner}/${repo}#${pr.number} (${runs.length} run(s)).`);
  }
}

module.exports = { notifyAwaitingApproval, parseInputs, MARKER_PREFIX };
