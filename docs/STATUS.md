# Status

What works, what is not proven and what is missing, as of 30 December 2026. The build log this file used to hold is in the Git history (`git log -- docs/STATUS.md`).

## Checked

- Tests run on GitHub for every pull request (`.github/workflows/qa.yml`): the full suite, and a build of the production images.
- Full live runs with all testing modules on layerscache.com. The app, the tickets and both PDFs show one defect count.
- Password reset and alert e-mails, against a test mail server.
- The launch decision (`packages/core/src/release.ts`): every finished run says whether the site can launch, what to fix first, what to fix soon and what can wait. The app, the chat and both PDFs show the same one. A site the test could not sign in to is never cleared.

## Not proven yet

- **The production containers for the runs' browsers** (`browser` and `egress` in `docker-compose.prod.yml`): the code is tested and the file is valid, but they have not been started on a server.
- **Other kinds of website.** The defect registry holds results from two sites only.
- **Signed-in pages** in recent live runs: the last three ran without an account.
- **The newest load-test rules** on a live site (automated tests only).
- **E-mail through a real mail server** (`QA_SMTP_URL`).
- **Single sign-on** with a real provider (tested against a mock).

## Missing

- A sandbox for runs shown in a visible window (`QA_WEB_WATCH=1`) and for sites on a private address: their browser runs on this computer, and the run says so.
- MicroVM isolation (`packages/runner/src/isolation/firecracker.ts` is a placeholder).
