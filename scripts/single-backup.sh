#!/bin/sh
# Write to the owned backup filesystem. Keep the original archive outside rotation.
set -eu
: "${BACKUP_OWNER_ID:?Set the reviewed backup owner}"
printf '%s\n' "$BACKUP_OWNER_ID" | grep -Eq '^[a-f0-9]{32}$' || exit 1
cd /backups
[ ! -L .nerkhbaan-owner ] || exit 1
if [ -f .nerkhbaan-owner ]; then
  [ "$(cat .nerkhbaan-owner)" = "$BACKUP_OWNER_ID" ] || exit 1
else
  [ -z "$(ls -A .)" ] || exit 1
  printf '%s\n' "$BACKUP_OWNER_ID" > .nerkhbaan-owner
fi
archive=/backups
case "${BACKUP_ROTATE_DAILY:-false}" in
  false) ;;
  true)
    daily=/backups/daily
    [ ! -L "$daily" ] || exit 1
    if [ ! -d "$daily" ]; then
      (umask 077; mkdir "$daily"; printf '%s\n' "$BACKUP_OWNER_ID" > "$daily/.nerkhbaan-owner")
    fi
    [ -f "$daily/.nerkhbaan-owner" ] && [ ! -L "$daily/.nerkhbaan-owner" ] || exit 1
    [ "$(cat "$daily/.nerkhbaan-owner")" = "$BACKUP_OWNER_ID" ] || exit 1
    [ "$(stat -c %d "$archive")" = "$(stat -c %d "$daily")" ] || exit 1
    cd "$daily"
    ;;
  *) exit 1 ;;
esac

verify_dump() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -f "$1.sha256" ] && [ ! -L "$1.sha256" ] || return 1
  [ "$(sha256sum "$1")" = "$(cat "$1.sha256")" ]
}

while :; do
  # Keep host free space and this bounded filesystem separate from old backups.
  available=$(df -Pk . | awk 'NR==2 {print $4}')
  used=$(du -sk . | awk '{print $1}')
  [ "$available" -ge 262144 ] && [ "$used" -lt 786432 ] || exit 1
  name="nerkhbaan-$(date -u +%Y%m%dT%H%M%SZ)-${BACKUP_OWNER_ID}.dump"
  [ ! -e "$name" ] && [ ! -e "$name.partial" ] || exit 1
  PGOPTIONS='-c jit=off' pg_dump -Fc --no-owner --no-acl -f "$name.partial"
  pg_restore -l "$name.partial" > /tmp/backup-toc.txt
  for table in users alerts canonical_quotes; do
    grep -q " TABLE public $table " /tmp/backup-toc.txt
  done
  mv "$name.partial" "$name"
  sha256sum "$name" > "$name.sha256.partial"
  mv "$name.sha256.partial" "$name.sha256"
  if [ "${BACKUP_ROTATE_DAILY:-false}" = true ]; then
    verify_dump "$name"
    sync -f .
    for previous in nerkhbaan-????????T??????Z-"$BACKUP_OWNER_ID".dump; do
      [ "$previous" != "$name" ] || continue
      # Validate all candidates before retiring any previous daily copy.
      printf '%s\n' "$previous" | grep -Eq '^nerkhbaan-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{32}\.dump$'
      [ "$previous" \< "$name" ] && verify_dump "$previous" || exit 1
    done
    for previous in nerkhbaan-????????T??????Z-"$BACKUP_OWNER_ID".dump; do
      [ "$previous" != "$name" ] || continue
      rm -- "$previous" "$previous.sha256"
    done
  fi
  date -u +%s > "$archive/.last-success.tmp"
  mv "$archive/.last-success.tmp" "$archive/last-success"
  printf 'Checked project backup completed.\n'
  sleep "${BACKUP_INTERVAL_SECONDS:-86400}"
done
