#!/bin/sh
# Startet DIVIDE als Benutzer "node". Bestehende Volumes gehören noch root und
# werden vorher übergeben. Läuft bei jedem Start, ändert aber nur, was nötig ist.
set -eu

# Mit `user:` bzw. `--user` gestartet: Rechte sind Sache des Betreibers.
if [ "$(id -u)" != 0 ]; then exec "$@"; fi

DATA_DIR=/data
DB_FILE="${DB_PATH:-$DATA_DIR/divide.db}"
DB_DIR="$(readlink -f "$(dirname "$DB_FILE")" || dirname "$DB_FILE")"
DB_FILE="$DB_DIR/$(basename "$DB_FILE")"

warn() { echo "[DIVIDE] WARNUNG: $*" >&2; }

# Ohne SETUID/SETGID (z. B. `cap_drop: ALL`) ist kein Wechsel möglich. Dann auch
# nichts übergeben: root ohne DAC_OVERRIDE käme sonst selbst nicht mehr an die Daten.
if ! su-exec node true 2>/dev/null; then
  warn "Wechsel zum Benutzer node nicht erlaubt (Capabilities SETUID/SETGID fehlen). DIVIDE läuft weiter als root."
  warn "Abhilfe: /data auf dem Host an $(id -u node):$(id -g node) übergeben und den Container mit 'user: \"$(id -u node):$(id -g node)\"' starten."
  exec "$@"
fi

# Übergibt genau einen Pfad an node, wenn er jemand anderem gehört (-h: folgt keinem Symlink)
own() {
  [ -e "$1" ] || return 0
  [ "$(stat -c %u "$1")" = "$(id -u node)" ] || chown -h node:node "$1" 2>/dev/null || chown_failed=1
}

chown_failed=0

# Rekursiv wird ausschließlich /data übergeben.
if [ -d "$DATA_DIR" ]; then
  find "$DATA_DIR" -xdev ! -user node -exec chown -h node:node {} + 2>/dev/null || chown_failed=1
fi

# Abweichender DB_PATH: nur die Datenbankdateien und ihr Verzeichnis, nie rekursiv.
# Systemverzeichnisse selbst bleiben unverändert.
case "$DB_DIR/" in
  "$DATA_DIR"/*) ;;
  *)
    case "$DB_DIR/" in
      /|/app/|/app/backend/*|/app/frontend/*|/home/|/media/|/mnt/|/opt/|/root/|/run/|/srv/|/tmp/|/var/|/var/lib/|\
      /bin/*|/boot/*|/dev/*|/etc/*|/lib/*|/proc/*|/sbin/*|/sys/*|/usr/*) ;;
      *) su-exec node test -w "$DB_DIR" 2>/dev/null || own "$DB_DIR" ;;
    esac
    for f in "$DB_FILE" "$DB_FILE-wal" "$DB_FILE-shm" "$DB_FILE-journal"; do own "$f"; done
    ;;
esac

# Entzieht node sich selbst die Schreibrechte, darf das beim nächsten Start nicht
# zum Lauf als root führen: als node die eigenen Rechte wiederherstellen.
su-exec node chmod u+rwx "$DB_DIR" 2>/dev/null || true
for f in "$DB_FILE" "$DB_FILE-wal" "$DB_FILE-shm" "$DB_FILE-journal"; do
  [ ! -e "$f" ] || su-exec node chmod u+rw "$f" 2>/dev/null || true
done

# Entscheidend ist, ob node die Datenbank wirklich schreiben kann. SQLite braucht
# dafür auch Schreibrechte im Verzeichnis (-wal, -shm).
if su-exec node sh -c '
  [ -w "$1" ] && [ -x "$1" ] || exit 1
  for f in "$2" "$2-wal" "$2-shm" "$2-journal"; do [ ! -e "$f" ] || [ -w "$f" ] || exit 1; done
' sh "$DB_DIR" "$DB_FILE" 2>/dev/null; then
  exec su-exec node "$@"
fi

[ "$chown_failed" = 0 ] || warn "Dateirechte in $DB_DIR ließen sich nicht ändern (z. B. NFS mit root_squash oder fehlende Capabilities)."
warn "Benutzer node (UID $(id -u node)) kann $DB_FILE nicht schreiben. DIVIDE läuft deshalb weiter als root."
warn "Abhilfe: Verzeichnis auf dem Host mit 'chown -R $(id -u node):$(id -g node) <verzeichnis>' übergeben oder den Container mit passendem 'user:' starten."
exec "$@"
