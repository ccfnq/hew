# Collins' fork of Hew: build and release recipes. See LOCUS.md.

set shell := ["bash", "-euo", "pipefail", "-c"]

upstream := "https://github.com/hew3d/hew"
fork := "ccfnq/hew"

default:
    @just --list

# Build the Locus-hosted web app and pack it like upstream's hew-web tarball.
build-locus tag="":
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    [ -n "$tag" ] || tag="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-locus*')-locus"
    # The one origin allowed to frame the editor and send it commands (HEW_EMBED_ORIGIN overrides it for a local Locus).
    VITE_HEW_LOCUS=1 VITE_HEW_EMBED_ORIGIN="${HEW_EMBED_ORIGIN:-https://locus.ccfnq.com.au}" HEW_WEB_SOURCES=off VITE_HEW_CATALOG_URL= pnpm --dir shells/web build
    mkdir -p dist
    # Same layout as upstream's release: web root, then deploy/ at the top level.
    tar -czf "dist/hew-web-$tag.tar.gz" -C shells/web/dist . -C ../ deploy
    ls -l "dist/hew-web-$tag.tar.gz"

# Build and publish a GitHub release of the fork. <tag> is e.g. v1.5.0-locus.1.
release-locus tag:
    #!/usr/bin/env bash
    set -euo pipefail
    # The tarball must be built from exactly the source the release points at.
    [ -z "$(git status --porcelain)" ] || { echo "release-locus: the working tree is not clean" >&2; exit 1; }
    git fetch origin main
    [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "release-locus: HEAD is not origin/main" >&2; exit 1; }
    base="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-locus*')"
    just build-locus "{{tag}}"
    notes="$(printf 'Collins build on upstream %s.\n\nSource for this build: https://github.com/{{fork}}\n\nFork commits since %s:\n\n%s\n' \
      "$base" "$base" "$(git log --no-merges --format='- %s (%h)' "$base"..HEAD)")"
    gh release create "{{tag}}" -R {{fork}} --target main --title "{{tag}}" --notes "$notes" "dist/hew-web-{{tag}}.tar.gz"

# Rebase the fork's commits onto an upstream release tag.
sync-upstream tag:
    git remote get-url upstream >/dev/null 2>&1 || git remote add upstream {{upstream}}
    git fetch upstream --tags
    git rebase --onto "{{tag}}" "$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-locus*')" main
    @echo "Rebased onto {{tag}}. Push with: git push --force-with-lease origin main"
