#!/usr/bin/env bash
set -uo pipefail
R=$PWD/.repro-8040
OUT=$R/out
CRATE=$PWD/crates/ardia-app
mkdir -p "$OUT"
V3=crates/ardia-app/src/plugins/v3/tests.rs
AU=crates/ardia-app/src/plugins/after_update/tests.rs
PU=crates/ardia-app/src/plugins/v3/host/process_unix.rs
cp "$V3" "$R/after_v3"; cp "$AU" "$R/after_au"; cp "$PU" "$R/after_pu"
FILTERS=(plugins::v3::tests::disabling_a_plugin_ends_every_process_it_started plugins::v3::tests::opencode_side_chat_streams_follows_the_active_tab_and_leaves_no_process_behind plugins::after_update::tests::a_command_gives_its_exit_code_and_what_it_left_running_is_ended plugins::after_update::tests::quitting_ends_what_a_leader_left_behind_after_it_exits_on_term plugins::test_processes)
build() {
  cargo test --locked -p ardia-app --lib --no-run --message-format=json 2>"$OUT/$1-build.err" \
    | python3 -c 'import json,sys
for l in sys.stdin:
    try: m=json.loads(l)
    except Exception: continue
    if m.get("reason")=="compiler-artifact" and m.get("executable") and m["target"]["name"]=="ardia_app" and m["profile"]["test"]: print(m["executable"])' | tail -1
}
run_set() {
  local name=$1 bin=$2 rounds=$3
  for i in $(seq 1 "$rounds"); do
    for mode in plain subreaper; do
      local log="$OUT/$name-$mode-$i.log"
      if [ $mode = plain ]; then
        (cd "$CRATE" && "$bin" "${FILTERS[@]}" --test-threads 8) >"$log" 2>&1
      else
        (cd "$CRATE" && python3 -I "$R/subreaper.py" "$bin" "${FILTERS[@]}" --test-threads 8) >"$log" 2>&1
      fi
      echo "$name $mode $i exit=$?" | tee -a "$OUT/summary.txt"
      grep -E "^test .* \.\.\. |^test result|panicked at|subreaper=" "$log" | sed "s/^/  /" >>"$OUT/summary.txt"
    done
  done
}
uname -a >"$OUT/env.txt"; cat /etc/os-release | head -2 >>"$OUT/env.txt"; git rev-parse HEAD >>"$OUT/env.txt"
cp "$R/before/crates_ardia-app_src_plugins_v3_tests.rs" "$V3"
cp "$R/before/crates_ardia-app_src_plugins_after_update_tests.rs" "$AU"
BEFORE=$(build before); cp "$BEFORE" "$R/bin-before"
cp "$R/after_v3" "$V3"; cp "$R/after_au" "$AU"
AFTER=$(build after); cp "$AFTER" "$R/bin-after"
sed -i 's/libc::killpg(self.pgid, signal);/libc::kill(self.pgid, signal);/' "$PU"
grep -c "libc::kill(self.pgid, signal);" "$PU" >"$OUT/control-patched.txt"
CONTROL=$(build control); cp "$CONTROL" "$R/bin-control"
cp "$R/after_pu" "$PU"
run_set before "$R/bin-before" 3
run_set after "$R/bin-after" 3
run_set control "$R/bin-control" 1
for mode in plain subreaper; do
  log="$OUT/after-wide-$mode.log"
  if [ $mode = plain ]; then (cd "$CRATE" && "$R/bin-after" plugins:: --test-threads 8) >"$log" 2>&1; else (cd "$CRATE" && python3 -I "$R/subreaper.py" "$R/bin-after" plugins:: --test-threads 8) >"$log" 2>&1; fi
  echo "after-wide $mode exit=$?" | tee -a "$OUT/summary.txt"
  grep -E "^test result|FAILED|failures:|^    plugins::|subreaper=" "$log" | sed "s/^/  /" >>"$OUT/summary.txt"
done
rm -f "$R"/bin-*
exit 0
