#!/usr/bin/env bash
set -u
out="$PWD/target/stress8032"
rm -rf "$out"; mkdir -p "$out"
exec > >(tee "$out/run.log") 2>&1
owner() { gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.GetConnectionUnixProcessID org.freedesktop.secrets 2>/dev/null | sed -n 's/.*uint32 \([0-9]*\).*/\1/p'; }
command -v cargo-nextest >/dev/null || curl -LsSf https://get.nexte.st/latest/linux | tar zxf - -C "$HOME/.cargo/bin"
command -v strace >/dev/null || sudo apt-get install -y -qq strace >/dev/null 2>&1
pid=$(owner)
[ -n "$pid" ] || echo "secrets name has no owner right after --unlock"
for i in $(seq 50); do [ -n "$pid" ] && break; sleep 0.1; pid=$(owner); done
ps -eo pid,ppid,pgid,sid,stat,args | grep '[g]nome-keyring'
echo "daemon=$pid uid=$(id -u) XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-}"
ps -o pid,ppid,pgid,sid,stat,args -p "$pid"
ps -o pid,ppid,pgid,sid,stat,args -p $$
sudo strace -tt -f -e trace=exit_group,exit -e signal=all -p "$pid" -o "$out/daemon.strace" &
dbus-monitor --session "type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.freedesktop.secrets'" > "$out/owner.log" 2>&1 &
( while sleep 0.2; do now=$(owner); if [ "$now" != "$pid" ]; then echo "$(date +%T.%N) owner changed $pid -> ${now:-none}"; ps -eo pid,ppid,pgid,sid,stat,lstart,args > "$out/ps-at-change.txt"; pid="$now"; fi; done ) &
flags=(--locked -p ardia-app --features ardia-app/attached-harness --lib)
time cargo nextest run "${flags[@]}" --no-run || exit 1
bin=$(cargo nextest list "${flags[@]}" --message-format json 2>/dev/null | python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(next(s["binary-path"] for s in d["rust-suites"].values()))')
echo "bin=$bin"
tests=(os_secrets::secret_service::tests::a_secret_round_trips_through_the_running_secret_service os_secrets::secret_service::tests::items_carry_the_attributes_libsecret_matches os_secrets::secret_service::tests::a_chromium_keyring_item_is_found_by_its_application sync_engine::keys::tests::the_linux_key_store_keeps_the_web_ui_item_in_the_secret_service)
stress() {
  local label="$1" n="$2" fails=0
  for t in "${tests[@]}"; do for i in $(seq "$n"); do echo "$t"; done; done | shuf > "$out/queue"
  fails=$(xargs -P 24 -I{} sh -c '"$0" --exact "$1" -q >/dev/null 2>>"$2/stress.err" || echo F' "$bin" {} "$out" < "$out/queue" | wc -l)
  echo "STRESS $label: $(wc -l < "$out/queue") runs, $fails failed, daemon now $(owner)"
}
stress before-suite 25
for r in 1 2; do
  echo "SUITE round $r daemon $(owner)"
  cargo nextest run "${flags[@]}" --no-fail-fast --status-level fail --final-status-level fail 2>&1 | grep -E "FAIL|Summary|panicked|Err" | head -40
  echo "SUITE round $r done daemon $(owner)"
done
stress after-suite 25
sleep 1
echo "--- daemon strace tail"; tail -30 "$out/daemon.strace"
echo "--- owner changes"; cat "$out/owner.log" | grep -A3 NameOwnerChanged | head -40
echo "--- stress errors"; sort "$out/stress.err" | uniq -c | sort -rn | head -20
