# notify-awaiting-approval-action

When a repository requires approval before workflows run for some outside contributors
(**Settings → Actions → General → Approval for running fork pull request workflows from contributors**),
the workflow runs for those pull requests sit in the *Awaiting approval* state until a maintainer clicks
**Approve and run**. GitHub sends no notification about this, so the pull request can wait unnoticed.

This action finds open pull requests whose current head commit has workflow runs awaiting approval, and
posts one comment on each listing those runs. The comment notifies people according to their watch
settings (see [Who gets notified](#who-gets-notified)), and the pull request shows up as having new activity.

Each comment carries a hidden marker with the head commit SHA, so a pull request gets one comment per
commit that needs approval, no matter how often the action runs.

## Usage

Add a scheduled workflow to each repository you want to watch, for example
`.github/workflows/notify-awaiting-approval.yml`:

```yaml
name: Notify Workflows Awaiting Approval

on:
  schedule:
    - cron: "0 * * * *" # hourly
  workflow_dispatch:
    inputs:
      dry-run:
        description: Log the comments that would be posted instead of posting them
        type: boolean
        default: true

permissions:
  actions: read
  issues: write
  pull-requests: write

concurrency:
  group: notify-awaiting-approval
  cancel-in-progress: false

jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - uses: moveit/notify-awaiting-approval-action@v1
        with:
          dry-run: ${{ github.event_name == 'workflow_dispatch' && inputs.dry-run }}
          # Optional: maintainers to @mention in each notice
          mentions: maintainer-one, maintainer-two
```

Scheduled runs post comments. Manual runs from the Actions tab default to a dry run that only logs what
it would post.

## Inputs

| Input | Default | Description |
|---|---|---|
| `repository` | the repository running the workflow | Repository to check, as `owner/repo`. |
| `dry-run` | `false` | If `true`, log the comments that would be posted instead of posting them. |
| `mentions` | none | GitHub usernames to @mention in each new notice, separated by commas, spaces, or newlines. The leading `@` is optional. |
| `token` | `GITHUB_TOKEN` | Token used to read pull requests and workflow runs and to post comments. |

`GITHUB_TOKEN` can only comment on the repository running the workflow. To check another repository,
pass a GitHub App or personal access token that can write comments there, or set `dry-run: true`.
An invalid `repository`, `dry-run`, or `mentions` value fails the step.

`mentions` takes individual usernames only. Team mentions such as `@org/team` are rejected, because it
is not verified that a team mention posted with `GITHUB_TOKEN` notifies the team, and a mention that
silently notifies nobody would defeat the purpose.

## Who gets notified

A notice is an ordinary pull request comment posted by `github-actions[bot]`, so GitHub delivers it
like any other new comment. What a person receives depends on their **Watch** setting for the
repository:

| Watch setting | Notified of a notice? |
|---|---|
| **All Activity** | Yes, for every notice on every pull request. |
| **Custom → Pull requests** | Yes, for every notice. This is the narrowest setting that catches every notice without `mentions`. |
| **Participating and @mentions** (the default) | Only on pull requests they already participate in: they opened it, commented, were assigned or requested as a reviewer, were @mentioned, or clicked **Subscribe**. A maintainer who hasn't touched a first-time contributor's pull request gets nothing. The contributor, as author, does get the notice, but can't approve the runs. |
| **Ignore** | No, not even when listed in `mentions`. Ignoring a repository also suppresses @mention notifications. |

### When `mentions` matters

Use `mentions` to reach specific maintainers on any watch setting except **Ignore**. Every user it lists is
@mentioned in each new notice. That notifies them even on **Participating and @mentions**, and it
subscribes them to the pull request from then on.

Each notice is posted once per pull request head commit:

- **A new commit needs approval:** a new notice is posted, so everyone in `mentions` (and every
  participant) is notified again. Each push from a contributor who needs approval needs a new approval.
- **The notice for the current commit already exists:** nothing is posted and nobody is notified,
  however often the action runs. Changing `mentions` later doesn't re-notify for notices that
  already exist.
- **Someone joins the pull request after the notice is posted** (a later @mention or review request):
  GitHub doesn't notify them about earlier comments. They see the notice when they open the pull
  request, and they are notified of notices for later commits.

## Permissions

The job needs `actions: read` to list workflow runs, and `issues: write` and `pull-requests: write` to
comment on pull requests. A dry run needs only read access.

## Development

The logic lives in `notify.js`, and `action.yml` runs it through
[`actions/github-script`](https://github.com/actions/github-script). Run the tests with Node.js 24:

```bash
node --test
```
