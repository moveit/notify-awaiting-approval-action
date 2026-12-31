'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { notifyAwaitingApproval, parseInputs, MARKER_PREFIX } = require('../notify.js');

const PAGE_SIZE = 100;
// GitHub returns at most this many workflow runs for a filtered search, even with pagination.
const SEARCH_CAP = 1000;

// In-memory stand-in for the octokit client that actions/github-script provides.
// `paginate` returns every item; calling an endpoint directly returns only the first page,
// like the real API, so a caller that forgets to paginate sees truncated data.
// `commentErrors` maps a PR number to the error that creating a comment on it rejects with.
function fakeGitHub({ pulls = [], runs = [], comments = {}, commentErrors = {} } = {}) {
  const created = [];
  const attempted = [];
  // `items(params)` returns every item; `shape(page)` wraps one page the way the API does.
  const endpoint = (items, shape = (page) => page) => {
    const fn = async (params) => ({ data: shape(items(params).slice(0, PAGE_SIZE)) });
    fn.all = items;
    return fn;
  };
  const github = {
    paginate: async (fn, params) => fn.all(params),
    rest: {
      pulls: {
        list: endpoint((params) => {
          assert.equal(params.state, 'open');
          return pulls;
        }),
      },
      actions: {
        listWorkflowRunsForRepo: endpoint(
          (params) => {
            assert.equal(params.status, 'action_required');
            const matching = params.head_sha ? runs.filter((r) => r.head_sha === params.head_sha) : runs;
            return matching.slice(0, SEARCH_CAP);
          },
          (page) => ({ total_count: runs.length, workflow_runs: page })
        ),
      },
      issues: {
        listComments: endpoint(({ issue_number }) => comments[issue_number] ?? []),
        createComment: async (params) => {
          attempted.push(params.issue_number);
          if (commentErrors[params.issue_number]) {
            throw commentErrors[params.issue_number];
          }
          created.push(params);
          return { data: {} };
        },
      },
    },
  };
  return { github, created, attempted };
}

function fakeCore() {
  const logs = [];
  return { logs, info: (m) => logs.push(m), error: (m) => logs.push(`ERROR ${m}`) };
}

// Mimics an octokit RequestError.
function httpError(status, headers = {}) {
  return Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });
}

const pr = (number, sha) => ({ number, head: { sha } });
const run = (id, sha, name = `workflow-${id}`) => ({
  id,
  name,
  head_sha: sha,
  html_url: `https://github.com/o/r/actions/runs/${id}`,
});
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_OLD = 'c'.repeat(40);

async function invoke(state, { dryRun = false, mentions } = {}) {
  const { github, created } = fakeGitHub(state);
  const core = fakeCore();
  await notifyAwaitingApproval({ github, core }, { owner: 'o', repo: 'r', dryRun, mentions });
  return { created, logs: core.logs };
}

test('posts nothing when there are no open PRs', async () => {
  const { created } = await invoke({ pulls: [], runs: [run(1, SHA_A)] });
  assert.deepEqual(created, []);
});

test('posts nothing when no runs await approval', async () => {
  const { created } = await invoke({ pulls: [pr(7, SHA_A)], runs: [] });
  assert.deepEqual(created, []);
});

test('ignores runs for closed PRs and superseded commits', async () => {
  const { created } = await invoke({ pulls: [pr(7, SHA_A)], runs: [run(1, SHA_OLD)] });
  assert.deepEqual(created, []);
});

test('posts one comment per PR listing every awaiting run, tagged with the head SHA', async () => {
  const { created } = await invoke({
    pulls: [pr(7, SHA_A)],
    runs: [run(1, SHA_A, 'CI'), run(2, SHA_A, 'Format')],
  });
  assert.equal(created.length, 1);
  const [comment] = created;
  assert.equal(comment.owner, 'o');
  assert.equal(comment.repo, 'r');
  assert.equal(comment.issue_number, 7);
  assert.match(comment.body, /`aaaaaaa`/);
  assert.ok(comment.body.includes('- [CI](https://github.com/o/r/actions/runs/1)'));
  assert.ok(comment.body.includes('- [Format](https://github.com/o/r/actions/runs/2)'));
  assert.ok(comment.body.includes(`${MARKER_PREFIX}${SHA_A} -->`));
});

test('does not notify the same PR twice for the same head SHA', async () => {
  const { created } = await invoke({
    pulls: [pr(7, SHA_A)],
    runs: [run(1, SHA_A)],
    comments: { 7: [{ body: 'hello' }, { body: `old notice\n${MARKER_PREFIX}${SHA_A} -->` }] },
  });
  assert.deepEqual(created, []);
});

test('notifies again after a new push needs approval', async () => {
  const { created } = await invoke({
    pulls: [pr(7, SHA_B)],
    runs: [run(1, SHA_A), run(2, SHA_B)],
    comments: { 7: [{ body: `${MARKER_PREFIX}${SHA_A} -->` }] },
  });
  assert.equal(created.length, 1);
  assert.ok(created[0].body.includes(`${MARKER_PREFIX}${SHA_B} -->`));
  assert.ok(!created[0].body.includes('/runs/1)'));
});

test('notifies every open PR that shares an awaiting head SHA', async () => {
  const { created } = await invoke({ pulls: [pr(7, SHA_A), pr(8, SHA_A)], runs: [run(1, SHA_A)] });
  assert.deepEqual(
    created.map((c) => c.issue_number),
    [7, 8]
  );
});

test('finds awaiting runs beyond the first page of results', async () => {
  // 100 stale runs fill the first page; the run for the open PR is on the second.
  const stale = Array.from({ length: PAGE_SIZE }, (_, i) => run(i + 1, SHA_OLD));
  const { created } = await invoke({ pulls: [pr(7, SHA_A)], runs: [...stale, run(500, SHA_A)] });
  assert.equal(created.length, 1);
  assert.equal(created[0].issue_number, 7);
});

test('finds awaiting runs for open PRs when the run search hits the result cap', async () => {
  // Stale runs fill the capped search, so the run for the open PR is only found by head SHA.
  const stale = Array.from({ length: SEARCH_CAP }, (_, i) => run(i + 1, SHA_OLD));
  const { created } = await invoke({
    pulls: [pr(7, SHA_A), pr(8, SHA_B)],
    runs: [...stale, run(5000, SHA_A, 'CI')],
  });
  assert.deepEqual(
    created.map((c) => c.issue_number),
    [7]
  );
  assert.ok(created[0].body.includes('- [CI](https://github.com/o/r/actions/runs/5000)'));
});

test('keeps notifying other PRs when one comment is rejected, then fails naming that PR', async () => {
  const { github, created } = fakeGitHub({
    pulls: [pr(7, SHA_A), pr(8, SHA_B)],
    runs: [run(1, SHA_A), run(2, SHA_B)],
    commentErrors: { 7: httpError(403) },
  });
  const core = fakeCore();
  await assert.rejects(
    notifyAwaitingApproval({ github, core }, { owner: 'o', repo: 'r', dryRun: false }),
    (err) => {
      assert.match(err.message, /o\/r#7/);
      assert.doesNotMatch(err.message, /#8/);
      return true;
    }
  );
  assert.deepEqual(
    created.map((c) => c.issue_number),
    [8]
  );
  assert.ok(core.logs.some((l) => l.startsWith('ERROR') && l.includes('o/r#7')));
});

test('stops at once on a rate-limit error instead of sending more requests', async () => {
  for (const error of [httpError(429), httpError(403, { 'x-ratelimit-remaining': '0' }), httpError(403, { 'retry-after': '60' })]) {
    const { github, attempted } = fakeGitHub({
      pulls: [pr(7, SHA_A), pr(8, SHA_B)],
      runs: [run(1, SHA_A), run(2, SHA_B)],
      commentErrors: { 7: error },
    });
    await assert.rejects(
      notifyAwaitingApproval({ github, core: fakeCore() }, { owner: 'o', repo: 'r', dryRun: false }),
      (err) => err === error
    );
    assert.deepEqual(attempted, [7]);
  }
});

test('dry run logs the comment it would post and posts nothing', async () => {
  const { created, logs } = await invoke({ pulls: [pr(7, SHA_A)], runs: [run(1, SHA_A)] }, { dryRun: true });
  assert.deepEqual(created, []);
  assert.ok(logs.some((l) => l.startsWith('[DRY RUN]') && l.includes('o/r#7')));
});

test('lists every mentioned user on one cc line just before the marker', async () => {
  const { created } = await invoke(
    { pulls: [pr(7, SHA_A), pr(8, SHA_B)], runs: [run(1, SHA_A), run(2, SHA_B)] },
    { mentions: ['alice', 'bob-2'] }
  );
  assert.equal(created.length, 2);
  for (const { body } of created) {
    const lines = body.split('\n');
    assert.equal(lines.at(-2), 'cc @alice @bob-2');
    assert.ok(lines.at(-1).startsWith(MARKER_PREFIX));
  }
});

test('adds no cc line when no users are listed', async () => {
  for (const mentions of [undefined, []]) {
    const { created } = await invoke({ pulls: [pr(7, SHA_A)], runs: [run(1, SHA_A)] }, { mentions });
    assert.ok(!created[0].body.includes('@'), created[0].body);
    assert.ok(!created[0].body.includes('cc '), created[0].body);
  }
});

test('mentions nobody when the PR was already notified for its head SHA', async () => {
  const { created } = await invoke(
    { pulls: [pr(7, SHA_A)], runs: [run(1, SHA_A)], comments: { 7: [{ body: `${MARKER_PREFIX}${SHA_A} -->` }] } },
    { mentions: ['alice'] }
  );
  assert.deepEqual(created, []);
});

test('dry run logs the cc line it would post', async () => {
  const { created, logs } = await invoke(
    { pulls: [pr(7, SHA_A)], runs: [run(1, SHA_A)] },
    { dryRun: true, mentions: ['alice'] }
  );
  assert.deepEqual(created, []);
  assert.ok(logs.some((l) => l.startsWith('[DRY RUN]') && l.includes('cc @alice')));
});

test('parseInputs accepts owner/repo and boolean dry-run strings', () => {
  assert.deepEqual(parseInputs({ repository: 'moveit/moveit2', dryRun: 'false' }), {
    owner: 'moveit',
    repo: 'moveit2',
    dryRun: false,
    mentions: [],
  });
  assert.equal(parseInputs({ repository: 'o/r', dryRun: 'true' }).dryRun, true);
  assert.equal(parseInputs({ repository: 'o/r', dryRun: ' TRUE ' }).dryRun, true);
});

test('parseInputs rejects malformed repository values', () => {
  for (const repository of ['', 'moveit', 'moveit/', '/moveit2', 'a/b/c', 'o/r; rm -rf /']) {
    assert.throws(() => parseInputs({ repository, dryRun: 'false' }), /repository/, repository);
  }
});

test('parseInputs rejects dry-run values that are not true or false', () => {
  for (const dryRun of ['', 'yes', '1', 'flase']) {
    assert.throws(() => parseInputs({ repository: 'o/r', dryRun }), /dry-run/, dryRun);
  }
});

test('parseInputs splits mentions on commas and whitespace, with or without a leading @', () => {
  const parse = (mentions) => parseInputs({ repository: 'o/r', dryRun: 'false', mentions }).mentions;
  assert.deepEqual(parse(undefined), []);
  assert.deepEqual(parse(''), []);
  assert.deepEqual(parse('  \n '), []);
  assert.deepEqual(parse('alice'), ['alice']);
  assert.deepEqual(parse('@alice, bob\n  @Carol-9 ,,dave'), ['alice', 'bob', 'Carol-9', 'dave']);
  assert.deepEqual(parse('a'.repeat(39)), ['a'.repeat(39)]);
});

test('parseInputs rejects mentions that are not GitHub usernames', () => {
  for (const mentions of ['@', '-alice', 'moveit/maintainers', '@moveit/maintainers', 'al!ce', 'a'.repeat(40), 'alice @']) {
    assert.throws(
      () => parseInputs({ repository: 'o/r', dryRun: 'false', mentions }),
      /mentions/,
      mentions
    );
  }
});
