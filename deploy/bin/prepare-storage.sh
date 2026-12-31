#!/usr/bin/env bash
# Existing servers: install this reviewed script alongside common.sh, then run as root.
source /opt/gelion/bin/common.sh
[[ $EUID == 0 ]] || exit 77
lock
for directory in /opt/gelion /opt/gelion/data /opt/gelion/data/uploads /opt/gelion/data/media /opt/gelion/coordination /opt/gelion/coordination/writers.lock; do
  [[ ! -L $directory ]] || { echo 'Storage symlinks are not supported' >&2; exit 65; }
  [[ $directory == */writers.lock || ! -e $directory || -d $directory ]] || exit 65
done
install -d -m 0700 -o 1000 -g 1000 /opt/gelion/data/uploads /opt/gelion/data/media
install -d -m 0755 /opt/gelion/coordination
# Preserve the inode across installations, including while a backend holds it.
if [[ ! -e /opt/gelion/coordination/writers.lock ]]; then
  (set -o noclobber; : >/opt/gelion/coordination/writers.lock)
fi
[[ -f /opt/gelion/coordination/writers.lock ]] || exit 65
chown root:1000 /opt/gelion/coordination/writers.lock
chmod 0660 /opt/gelion/coordination/writers.lock
echo 'Private storage prepared; existing files were not changed'
