# Status

What works, what is not proven and what is missing, as of 27 December 2026. The build log this file used to hold is in the Git history (`git log -- docs/STATUS.md`).

## Checked

- Tests run on GitHub for every pull request (`.github/workflows/qa.yml`): the full suite, and a build of the production images.
- Full live runs with all testing modules on layerscache.com. The app, the tickets and both PDFs show one defect count.
- Password reset and alert e-mails, against a test mail server.

## Not proven yet

- **Other kinds of website.** The defect registry holds results from two sites only.
- **Signed-in pages** in recent live runs: the last three ran without an account.
- **The newest load-test rules** on a live site (automated tests only).
- **E-mail through a real mail server** (`QA_SMTP_URL`).
- **Single sign-on** with a real provider (tested against a mock).

## Missing

- A sandbox for the main live run: it runs inside the worker process. Only the cross-browser grid and the ZAP scan run in containers.
- MicroVM isolation (`packages/runner/src/isolation/firecracker.ts` is a placeholder).
