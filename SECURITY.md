# Security policy

## Responsible use

Trident is a security testing tool. It sends real, possibly high-volume, traffic to the targets you configure. Use it only:

- against systems you own,
- under a written authorization such as a penetration-test contract, or
- within the published scope and rules of a bug-bounty programme that allows automated testing.

Respect rate limits and rules of engagement. Use the built-in throttle, and set a per-run request cap for large runs. You are responsible for how you use this software. The authors accept no liability for misuse.

## Handling credentials

Sessions can hold live tokens, cookies and passwords. They are stored only in the app's local storage on your machine and are never sent anywhere except to the targets you choose. Don't share screenshots, exports or issue reports that contain real credentials or target data.

## Reporting a vulnerability in Trident

If you find a security issue in Trident itself, please report it privately through GitHub's **Report a vulnerability** button on the repository's *Security* tab, rather than opening a public issue. Include steps to reproduce and the affected version. We aim to reply within a week.
