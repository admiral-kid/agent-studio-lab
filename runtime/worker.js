// Module worker. The only requests load the immutable application and its runtime.
import { loadPyodide } from "./pyodide.mjs";
const root = new URL("./", self.location.href);
const base = new URL("../", root);
const filename = "/lab/data/studio.sqlite3";
const progress = (message) => self.postMessage({ progress: message });
const storageError =
  "ブラウザの保存領域を使用できません。サイトデータの許可と空き容量を確認し、再読み込みしてください。";
const staleError =
  "別のタブでデータが変更されました。再読み込みして最新版を開いてください。";
let storage,
  revision = 0,
  runtime,
  dispatch,
  fatal;

function connect() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("agent-studio-lab:" + base.pathname, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("state");
    req.onerror = req.onblocked = () => reject(new Error(storageError));
    req.onsuccess = () => resolve(req.result);
  });
}

function restore() {
  return new Promise((resolve, reject) => {
    const tx = storage.transaction("state");
    const store = tx.objectStore("state");
    const version = store.get("revision"),
      data = store.get("sqlite");
    tx.onabort = () => reject(new Error(storageError));
    tx.oncomplete = () => {
      revision = version.result ?? 0;
      if (Boolean(data.result) !== Boolean(revision))
        return reject(new Error(storageError));
      resolve(data.result);
    };
  });
}

// Compare and write in the same transaction to prevent one tab replacing another's history.
function persist() {
  const bytes = runtime.FS.readFile(filename);
  return new Promise((resolve, reject) => {
    const tx = storage.transaction("state", "readwrite");
    const store = tx.objectStore("state");
    const current = store.get("revision");
    let stale = false;
    current.onsuccess = () => {
      if ((current.result ?? 0) !== revision) {
        stale = true;
        tx.abort();
        return;
      }
      store.put(bytes, "sqlite");
      store.put(revision + 1, "revision");
    };
    tx.onabort = () => reject(new Error(stale ? staleError : storageError));
    tx.oncomplete = () => {
      revision += 1;
      resolve();
    };
  });
}
async function asset(name) {
  const res = await fetch(new URL(name, root), {
    // The UI and the bundled Python API must agree across Pages releases.
    cache: "no-cache",
    credentials: "omit",
    redirect: "error",
  });
  if (!res.ok) throw new Error("Runtime file unavailable");
  return res;
}
async function start() {
  progress("ブラウザの保存先を確認中…");
  storage = await connect();
  const data = await restore();
  progress("実行環境を読み込み中…");
  const [py, modules, content] = await Promise.all([
    loadPyodide({ indexURL: root.href }),
    asset("modules.json").then((r) => r.json()),
    asset("studio.zip").then((r) => r.arrayBuffer()),
  ]);
  runtime = py;
  progress("データベースと検索機能を準備中…");
  await py.loadPackage(modules, { messageCallback: () => {} });
  py.FS.mkdirTree("/lab/data");
  if (data) py.FS.writeFile(filename, data);
  py.unpackArchive(content, "zip", { extractDir: "/lab" });
  progress("14課題の教材と進捗を確認中…");
  py.runPython(`
import os,sys
os.environ["STUDIO_DB"] = "/lab/data/studio.sqlite3"
sys.path.insert(0, "/lab/backend")
from app.browser import initialize, dispatch
initialize()
`);
  dispatch = py.globals.get("dispatch");
  if (!data) await persist();
}
let ready;
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    const { id, method, path, env, body } = data;
    if (fatal) {
      self.postMessage({ id, error: fatal });
      return;
    }
    try {
      ready ??= start();
      await ready;
      const result = JSON.parse(dispatch(method, path, env, body));
      if (method !== "GET" && result.status < 400) await persist();
      self.postMessage({ id, ...result });
    } catch (err) {
      if (["127.0.0.1", "localhost"].includes(location.hostname))
        console.error(err);
      fatal = [staleError, storageError].includes(err.message)
        ? err.message
        : "ブラウザ版を読み込めませんでした。通信状況とブラウザの保存設定を確認し、再読み込みしてください。";
      self.postMessage({ id, error: fatal });
    }
  });
};
