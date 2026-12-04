# Release security checks

Every Backend CI run (push, pull request, manual and daily at 05:23 UTC) audits
both production and complete npm dependencies. Moderate, high and critical npm
advisories block the run. The same gates run in the manual Cloud Build below.
The daily run never starts a release: the staging release workflow accepts only
a successful Backend run whose original event was a trusted main-branch push.

Backend integration runs build a disposable Linux/amd64 PostgreSQL 17 database
from [the CI Dockerfile](ci-postgis/Dockerfile). It rebuilds the PostGIS 3.6.4
core library with the upstream FlatGeobuf fixes. The shared base stage applies
current Alpine security packages to both the build and runtime stages while
retaining the pinned PostgreSQL/PostGIS source. The database runs as
`postgres` and the image omits `gosu`. The `ci-postgis` scanner profile blocks
every reported severity, including unfixed findings. CI starts the exact scanned
image ID, checks valid and malformed input in the [native decoder](ci-postgis/check-decoder.sql)
and runs the backend integration tests against it. The `ci-postgis-security-`
artifact contains the scan receipt and full report. This image is job-local.

The final runtime image is scanned with **Trivy 0.75.0** for OS packages and
application libraries. **HIGH and CRITICAL findings block, including unfixed
findings**. Low/medium/unknown findings remain in the report. End-of-life OS,
missing OS/npm inventory, mismatched image identity, tool failure or unavailable
advisory database also fail. There are no suppressions or `ignore-unfixed`
exceptions. Investigate a blocked base image and rebuild with updated packages;
do not silently weaken the policy.

`scan-image.py` downloads the official Linux amd64 release archive and verifies
its source-pinned SHA-256 before extracting only the executable. It uses a fresh
advisory cache, empty configuration/ignore files, and removes inherited `TRIVY_*`
overrides. Keep this version/checksum current through a reviewed change; the
scheduled check updates advisory data, not the executable itself.

```bash
python3 -m unittest discover -s deploy/security -p 'test_*.py'
node --test deploy/security/gaxios-uuid.test.cjs
node --test deploy/security/typescript-project-glob.test.cjs
# Linux amd64 runner with Docker; image must carry the exact OCI revision label.
python3 deploy/security/scan-image.py --image "$IMMUTABLE_IMAGE" \
  --commit "$COMMIT" --output security-results/image.json
```

`build-artifact.py` scans before pushing a newly built image, then scans the
exact immutable digest after pulling it. Reused commit tags also receive a fresh
scan. A failed scan cannot produce the release-image output. CI preserves the
receipt and full Trivy JSON, including failures, as workflow artifacts. Images
are built with `--pull` to obtain current Node 24 base-image packages.

Release references use the verified `linux/amd64` platform manifest rather than
its parent OCI index. The registry verifier checks index, manifest and config
bytes against their SHA-256 descriptors and binds the config's revision label to
the tested commit. Build, staging, production and Cloud Run readback therefore
use the same exact digest. Promotion rejects an unrelated child or a parent index
in place of the selected platform manifest.

The receipt's `imageId` always remains the SHA-256 of the exported configuration
bytes, matching Trivy's identity. Classic Docker uses that config digest as its
local ID; Docker's containerd store uses an OCI manifest or index digest instead.
The gate verifies each manifest/index descriptor's bytes, size and SHA-256 back
to that same config and the exported layer list. BuildKit provenance attestations
are recognized as metadata; ambiguous runnable images and unproven IDs fail.
The verified descriptors are retained as `imageDescriptors` for the separate
Cloud Build digest-binding step. `dockerImageId` records the verified daemon ID;
the disposable database starts by that ID with `--platform linux/amd64`.
Identity checks finish before a passing image receipt is emitted, and a failed
CLI invocation invalidates any existing receipt at its output path.

The `Docker image identity` CI jobs exercise actual classic and containerd exports
on Ubuntu 24.04 and 26.04, including BuildKit provenance and an incorrect-ID
negative check. They push/pull only to a disposable loopback registry and check
the immutable registry reference against the original exported identities.
These scratch-image checks prove export/identity compatibility;
the separate runtime security job still performs the full Trivy scan. Locally,
run `python3 deploy/security/check-image-identity.py --help` for the Docker harness.

Format references: [Docker containerd image store](https://docs.docker.com/engine/storage/containerd/),
[containerd archive exporter](https://github.com/containerd/containerd/blob/v2.2.0/core/images/archive/exporter.go).

For an operator build without a local Docker daemon, commit/push first, then use
the reviewed Cloud Build configuration (no cloud calls occur by reading it):

```bash
gcloud builds submit --no-source --project=nextstop-tech-staging --region=europe-west3 \
  --config=deploy/security/cloudbuild.yaml \
  --substitutions=_COMMIT="$COMMIT"
```

The build checks out that exact commit from the fixed project repository, audits
npm, builds/exports the image, and scans it **before** the first push. After push,
the registry verifier checks the commit tag's immutable root, its unique
linux/amd64 manifest, and the configuration bytes and OCI revision. Docker then
pulls and inspects that exact platform manifest, binding the passing scan's
configuration digest to the release reference. The final compact JSON receipt
and registry identity proof are written to Cloud Logging, with no credentials.
Root/operator must capture both and Cloud Build's `results.images`, then
independently verify the registry manifest/configuration and exact commit before
accepting the image. `results.images` may identify the parent index; it must
match the proof's `tagImage`, whose verified child must match the scan receipt
and the deployment image. Direct manifest tags retain their original digest.
A pre-push receipt has `image: null` and is **not** a completed release receipt.
The full Trivy report lives in `/workspace/security-results/image.trivy.json`
during the build; blocking findings are also included in the logged receipt.
No extra logging bucket is created (`CLOUD_LOGGING_ONLY`).

A scan is evidence for one exact image at its recorded time. It does not make an
old image permanently safe; re-run the gate when selecting an existing image.
No deployment, IAM change or vulnerability exception is authorized by these
scripts themselves.

## Narrow dependency repair

Storage 8.2.0 uses gaxios 6.7.1, whose sole UUID operation is CommonJS `v4()` for
multipart boundaries. A scoped npm override upgrades its UUID 9.0.1 dependency to
11.1.1, the patched CommonJS line; it does not downgrade gaxios or force a new
Storage major. The executable transport regression exercises the actual gaxios
multipart preparation without network access. Remove the override when upstream
ships a compatible repaired dependency. The development-only brace-expansion
package is updated to 5.0.12 by the existing semver range.

The November 18, 2026 scheduled audit also blocked the development-only
`typescript-eslint -> tinyglobby -> picomatch` chain. At remediation time,
GHSA-fc5q-39xc-vjpf covered every published picomatch version (through 4.0.7)
with no patched release. The version-scoped override for
`@typescript-eslint/typescript-estree@8.67.0` therefore replaces tinyglobby with
the local `@nextstop/typescript-project-glob` adapter, backed by the already
used `glob` (now pinned to `14.0.7`). The vulnerable picomatch and fdir packages are removed from
the lockfile; no advisory is suppressed and no audit threshold changes.

The adapter implements only the reviewed consumer's `isDynamicPattern` and
`globSync(pattern, { cwd, expandDirectories: false, ignore })` calls and rejects
unsupported options. It retains files-only, case-sensitive discovery, symlink
following, and dotfile exclusion. Matches within each pattern are sorted;
typescript-estree retains pattern precedence and deduplication. This is a
project-file adapter, not a general tinyglobby replacement. The explicit local
development dependency lets npm resolve the scoped override from the project
root. Docker copies its sources before `npm ci`; production pruning removes
the development dependency.

The regression test exercises the installed parser's project discovery and real
type information, ignores, escaped paths, symlinks, and repeated-extglob inputs
in a subprocess with a deadline. Both GitHub and Cloud Build run it before the
unchanged npm audits. ESLint applies its existing typed rules to TypeScript;
the CommonJS adapter receives the core recommended rules. Reassess and remove
the adapter/override when upstream provides a repaired dependency; upgrading
typescript-estree requires reviewing its glob API and rerunning these tests.

Source: [picomatch repeated-extglob advisory](https://github.com/advisories/GHSA-fc5q-39xc-vjpf).

The December 4, 2026 scheduled audit stopped at the production dependency check:
`glob@14.0.3` and `minimatch@11.0.3` had new advisories. A separate complete audit
also identified the development-only `cross-spawn@7.0.6` used by ESLint. The
targeted repair pins the existing glob consumers to `14.0.7`, updates the existing
minimatch override and lock entry to `11.0.10`, and locks cross-spawn to `7.1.2`
within ESLint's existing supported range. The minimatch update also requires
`@isaacs/nonrecursive-glob-match@1.1.0`. No audit threshold or container policy
changes. The failed run never reached the image build or scan, so dependency
audit success alone does not establish a safe release image.

Sources: [glob ignore expansion](https://github.com/advisories/GHSA-qxr8-q827-836c),
[minimatch compilation](https://github.com/advisories/GHSA-cf2h-pxjq-68xw),
[minimatch escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4),
[minimatch cache exhaustion](https://github.com/advisories/GHSA-hqmv-qgp3-jx75),
[cross-spawn command injection](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
[cross-spawn argument injection](https://github.com/advisories/GHSA-m6qr-m48x-3xhh).

Sources: [UUID advisory and patched versions](https://github.com/uuidjs/uuid/security/advisories/GHSA-w5hq-g745-h8pq),
[official Trivy release](https://github.com/aquasecurity/trivy/releases/tag/v0.75.0),
[Trivy JSON report schema](https://github.com/aquasecurity/trivy/blob/v0.75.0/pkg/types/report.go),
[Trivy vulnerability filtering](https://trivy.dev/docs/dev/configuration/filtering/).

## Runtime image repair after the first real scan

The first image scan of commit `09dcf33` correctly blocked release: 84 OS
findings (21 distinct CVEs) and eight Node package findings met the HIGH/CRITICAL
threshold. All eight Node findings came from the base image's global npm, not
`/app/node_modules`. The complete scan remains an artifact of Backend run
`37220071385`; the image was not accepted for release.

The runtime now uses the official `node:24-alpine3.24` variant, with current
Alpine security packages and `postgresql17-client`. Both build and runtime stages
use the same musl-based distribution. PostgreSQL's server is not installed. The
three required versioned paths (`psql`, `pg_dump`, `pg_restore`) remain available
and their actual binaries must report major version 17 during the image build.
The final image removes global npm/npx and Yarn, which are not used by any
runtime entrypoint; the build stage retains npm for the locked dependency build.
No package inventory or advisory metadata is removed to hide findings.

The final image executes imports of its Google clients, App Attest verifier, PostgreSQL driver,
Fastify and provider parser libraries as UID1000, plus zlib round-trip and German
Intl/time-zone smoke checks. This catches missing shared libraries and common
musl/runtime regressions before push. The unchanged container security policy
still decides release acceptance; changing the base alone is not scan evidence.

Trixie was evaluated first. It fixes several Bookworm findings, but Debian's
tracker still lists unfixed ncurses/ACL/systemd findings there. Some Bookworm
findings are source-package/component mismatches (for example the MiniZip code
in CVE-2023-45853 is not built into the installed zlib binary). These observations
were not turned into blanket exclusions. Alpine reduces the installed runtime
components and must pass the same actual scan.

Sources: [official Node 24 Alpine image](https://github.com/nodejs/docker-node/blob/main/24/alpine3.24/Dockerfile),
[Alpine 3.24 signed package index](https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/APKINDEX.tar.gz),
[Debian MiniZip component clarification](https://security-tracker.debian.org/tracker/CVE-2023-45853).

## Existing VM production security backport

See [the security-only production backport](PRODUCTION-BACKPORT.md) for the
separate image based on the deployed production application and its private
staging validation. Its source history is integrated here without replacing
main's newer application, dependencies or deployment behavior.

The database owner applies and verifies the [PostGIS FlatGeobuf input
restrictions](POSTGIS-DECODER.md) on each restored or upgraded database.
