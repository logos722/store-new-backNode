#!/usr/bin/env bash
# Existing servers: install this reviewed script alongside common.sh, then run as root.
source /opt/gelion/bin/common.sh
[[ $EUID == 0 ]] || exit 77
lock
for directory in /opt/gelion /opt/gelion/data /opt/gelion/data/uploads /opt/gelion/data/media; do
  [[ ! -L $directory ]] || { echo 'Storage symlinks are not supported' >&2; exit 65; }
  [[ ! -e $directory || -d $directory ]] || exit 65
done
install -d -m 0700 -o 1000 -g 1000 /opt/gelion/data/uploads /opt/gelion/data/media
echo 'Private storage prepared; existing files were not changed'
