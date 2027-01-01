"""Render the six approved env keys privately; compare resolved Compose semantics."""
import base64
import json
import pathlib
import re
import sys

VALUES = {
    "IMPORT_UPLOAD_ROOT": "/var/lib/gelion/uploads",
    "IMPORT_7Z_PATH": "/usr/bin/7z",
    "MEDIA_ROOT": "/var/lib/gelion/media",
    "COMMERCE_ML_PRICE_TYPE_ID": "841092a8-e3d3-11e6-ab94-d017c2d57ada",
    "CATALOG_READER_MODE": "persistent",
    "IMPORT_WORKER_ENABLED": "false",
}


def render(source, destination):
    lines = []
    for line in pathlib.Path(source).read_text(encoding="utf-8").splitlines():
        assignment = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
        if not assignment or assignment[1] not in VALUES:
            lines.append(line)
    lines += [name + "=" + value for name, value in VALUES.items()]
    with pathlib.Path(destination).open("x", encoding="utf-8", newline="\n") as output:
        output.write("\n".join(lines) + "\n")


def verify(old_path, new_path):
    old, new = [json.loads(pathlib.Path(name).read_text()) for name in (old_path, new_path)]
    for name, value in VALUES.items():
        assert new["services"]["backend"]["environment"].pop(name) == value
        old["services"]["backend"]["environment"].pop(name, None)
    assert old == new, "UNEXPECTED_COMPOSE_CHANGE"


def program(work_path, destination_path):
    work = pathlib.Path(work_path)
    destination = pathlib.Path(destination_path)
    action = destination.stem
    assert action in ("check", "apply", "resume", "http")
    assert destination.parent.parent == work
    plan = base64.b64encode((work / "plan.json").read_bytes()).decode("ascii")
    body = 'const cutoverPlan = JSON.parse(Buffer.from("' + plan + '", "base64").toString("utf8"));\n'
    body += 'const cutoverAction = ' + json.dumps(action) + ';\n'
    body += (work / "catalog-cutover-runner.cjs").read_text() + "\n"
    body += """
(async () => {
  await mongoose.connect(process.env.MONGO_URI, {autoIndex:false, autoCreate:false, serverSelectionTimeoutMS:10000});
  try {
    let result;
    if (cutoverAction === 'check') result = await checkCutover(mongoose.connection.db, cutoverPlan);
    else if (cutoverAction === 'http') result = await verifyCutoverHttp(mongoose.connection.db, cutoverPlan);
    else result = await applyCutover(mongoose.connection.db, cutoverPlan, {
      offline:process.env.AC24_OFFLINE_CUTOVER === 'true', resume:cutoverAction === 'resume'});
    console.log(JSON.stringify(result));
  } finally {await mongoose.disconnect();}
})().catch(error => {
  const code = error?.code || error?.message;
  console.error('Cutover failed:', typeof code === 'string' && /^[A-Z_]{1,70}$/.test(code) ? code : 'CUTOVER_FAILED');
  process.exitCode = 1;
});
"""
    with destination.open("x", encoding="utf-8", newline="\n") as output:
        output.write(body)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 4 or sys.argv[1] not in ("render", "verify", "program"):
            raise ValueError("INVALID_ARGUMENTS")
        {"render": render, "verify": verify, "program": program}[sys.argv[1]](sys.argv[2], sys.argv[3])
    except Exception:
        print("Cutover configuration validation failed", file=sys.stderr)
        sys.exit(1)
