# DSBs github workflows

Collection of DSB custom github reusable workflows.

## Index

```
.github/workflows/
└───browser-tests.yml                 --> Runs a repo's own browser tests, e.g. Playwright, see ci-cd/README.md, "Browser tests".
└───ci-cd-build-deploy-maven-lib.yml  --> CI/CD workflow for maven artifacts ie. repos without apps to deploy.
└───ci-cd-gitops.yml                  --> CI/CD workflow for app repos, see ci-cd/README.md, "ci-cd-gitops.yml".
└───maven-artifacts-pruner.yml        --> Reusable workflow for pruning packages stored in GitHub Packages.
└───maven-versions-bumper.yml         --> Automatic update of third party dependencies, see doc below.
```
