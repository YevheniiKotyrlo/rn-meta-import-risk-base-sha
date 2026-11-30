# rn-meta-import-risk-base-sha

Reproducer for react/react-native's `.github/workflows/meta-import-risk.yml`: each job checks out the pull request's `base.sha` and then `require()`s scripts from `.github/workflow-scripts/` in that checkout, so a pull request whose `base.sha` predates the scripts fails with `Cannot find module`.

## Reproduce

```bash
node repro.mjs 59053
```

`repro.mjs` reads `meta-import-risk.yml` on `main`, resolves each job's `actions/checkout` `ref:` for the pull request the way `pull_request_target` does, downloads `.github/workflow-scripts/*.js` at that commit, and runs the job's `require()` lines against them by absolute path, as `actions/github-script` does. It exits 1 while a `require()` fails with `MODULE_NOT_FOUND` for a script that `main` has, 0 once every one loads, 2 when another step fails. Any open pull request number works in place of 59053; `GITHUB_TOKEN`, when set, authenticates the API calls.

The `ReproducerApp` folder is the template's and is not used.
