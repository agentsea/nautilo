# Debian 13 glibc refresh, December 9, 2026

Qualification of `07d09c9b` produced the same glibc findings on linux/amd64 and linux/arm64. The [retained fixture](../fixtures/glibc-qualification-2026-12-09.json) records the native image digests and the findings shared by each pair. All four native probes passed. Both security gates failed on both platforms.

| Image scanned | Packages | Policy result |
| --- | --- | --- |
| Bootstrap | libc6 at 2.41-12+deb13u5 | Seven failures covering four advisories. Two have supported Debian fixes. |
| Server | libc6 and libc-bin at 2.41-12+deb13u6 | Four unmatched high findings covering two advisories. |

Debian fixed CVE-2026-136270 and CVE-2026-84243 in `2.41-12+deb13u6`. The bootstrap Dockerfile now installs that release through the signed Debian package index. The server enforces the same minimum for both binary packages. The previous exceptions for CVE-2026-84243 have reached their removal condition. [Debian DSA-6693-1](https://security-tracker.debian.org/tracker/DSA-6693-1)

Debian still lists trixie-security as vulnerable to CVE-2026-146837 (message catalog handling) and CVE-2026-146838 (character conversion). Both have a Debian trixie disposition of `no-dsa`. The affected conversion modules appear in all four package inventories. A Debian 13 fix or vendor-confirmed backport requires a new review of any active disposition. For CVE-2026-146838, upstream identifies the fix as `622b721b2376ca512bcc4e671c26f1de9555d9a8`. [Debian CVE-2026-146837](https://security-tracker.debian.org/tracker/CVE-2026-146837) · [Debian CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838)

Replaying the original scanner output reproduces the original gates. The old bootstrap receipts describe u5. Qualifying the repaired bootstrap requires fresh native receipts for the u6 image.

## Disposition after the fresh u6 scans

Fresh qualification of `4c97da2d` verified the patched packages and passed the native probes for both images on amd64 and arm64. The only remaining blockers were CVE-2026-146837 and CVE-2026-146838. Grype reported each for libc6 and libc-bin on the server, and for libc6 on bootstrap.

On December 9 the maintainer accepted these high findings for exactly `2.41-12+deb13u6` through December 30, 2026 at 00:00 UTC. A supported Debian 13 fix or confirmed backport requires earlier removal. The server uses the existing scanner-neutral matching contract with Grype provenance. Bootstrap matches Grype only. Fixable findings continue to block release.
