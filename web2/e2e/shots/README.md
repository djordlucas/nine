# Visual baselines

`baseline/` holds Playwright screenshots of every section at the branch point of
`ui/redesign` (adr/web-ui-redesign.md): 9 routes × {light, dark} × {1440×900 desktop,
390×844 phone} = 36 shots, captured against the running dev daemon.

Each redesign phase re-captures the same matrix into `phase-N/` and the PR diff of
the two directories is the visual review. Regenerate with the harness used at
capture time (Playwright, `localStorage['nine.theme']` set before load).
