# notify-awaiting-approval-action

When a repository requires approval before workflows run for some outside contributors
(**Settings → Actions → General → Approval for running fork pull request workflows from contributors**),
the workflow runs for those pull requests sit in the *Awaiting approval* state until a maintainer clicks
**Approve and run**. GitHub sends no notification about this, so the pull request can wait unnoticed.

This action finds open pull requests whose current head commit has workflow runs awaiting approval, and
posts one comment on each listing those runs. The comment notifies people watching the repository, and
the pull request shows up as having new activity.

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
```

Scheduled runs post comments. Manual runs from the Actions tab default to a dry run that only logs what
it would post.

## Inputs

| Input | Default | Description |
|---|---|---|
| `repository` | the repository running the workflow | Repository to check, as `owner/repo`. |
| `dry-run` | `false` | If `true`, log the comments that would be posted instead of posting them. |
| `token` | `GITHUB_TOKEN` | Token used to read pull requests and workflow runs and to post comments. |

`GITHUB_TOKEN` can only comment on the repository running the workflow. To check another repository,
pass a GitHub App or personal access token that can write comments there, or set `dry-run: true`.
An invalid `repository` or `dry-run` value fails the step.

## Permissions

The job needs `actions: read` to list workflow runs, and `issues: write` and `pull-requests: write` to
comment on pull requests. A dry run needs only read access.

## Development

The logic lives in `notify.js`, and `action.yml` runs it through
[`actions/github-script`](https://github.com/actions/github-script). Run the tests with Node.js 24:

```bash
node --test
```
