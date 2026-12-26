/**
 * Runs named functions and classes of the studio Space's own source (workers/zerogpu-studio/app.py) in a plain
 * Python, without Gradio, ComfyUI or a GPU: `setup` puts stand-ins for what they use, `script` prints one JSON value.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const APP = join(import.meta.dirname, "..", "..", "workers", "zerogpu-studio", "app.py");

export function runStudioCode<T>(names: string[], setup: string, script: string, source = APP): T {
	const program = `
import ast, json, logging, math, os, re, sys, threading, time, traceback, types, uuid
tree = ast.parse(open(${JSON.stringify(source)}, encoding="utf8").read())
wanted = set(${JSON.stringify(names)})
def named(node):
    if isinstance(node, ast.Assign):
        return {t.id for t in node.targets if isinstance(t, ast.Name)}
    return {getattr(node, "name", None)}
body = [n for n in tree.body if named(n) & wanted]
missing = wanted - set().union(*[named(n) for n in body]) if body else wanted
if missing:
    sys.exit("not in app.py: " + ", ".join(sorted(missing)))
log = logging.getLogger("studio")
logging.disable(logging.CRITICAL)
def say(text, **parts):
    return text.format(**parts)
${setup}
exec(compile(ast.Module(body=body, type_ignores=[]), "app.py", "exec"), globals())
${script}
`;
	return JSON.parse(execFileSync("python3", ["-I", "-c", program], { encoding: "utf8" })) as T;
}
