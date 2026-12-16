// 校验多文件版本一致：tag 触发时还要求与 tag 完全一致。
// 路径按 monorepo 布局：应用在 apps/desktop，前端库在 apps/web。
import { readFileSync } from "node:fs";

const refName = process.env.GITHUB_REF_NAME ?? "";
const tag = /^v\d+\.\d+\.\d+$/.test(refName) ? refName.slice(1) : null;

const desktopPkg = JSON.parse(readFileSync("apps/desktop/package.json", "utf8")).version;
const webPkg = JSON.parse(readFileSync("apps/web/package.json", "utf8")).version;
const tauri = JSON.parse(readFileSync("apps/desktop/src-tauri/tauri.conf.json", "utf8")).version;

const cargoToml = readFileSync("apps/desktop/src-tauri/Cargo.toml", "utf8");
const cargoVersion = cargoToml.match(/^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m)?.[1];

const cargoLock = readFileSync("apps/desktop/src-tauri/Cargo.lock", "utf8");
const lockBlock = cargoLock
  .split("[[package]]")
  .find((block) => /^name\s*=\s*"keepmyeyes-desktop"$/m.test(block));
const lockVersion = lockBlock?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

const versions = {
  "apps/desktop/package.json": desktopPkg,
  "apps/web/package.json": webPkg,
  "apps/desktop/src-tauri/tauri.conf.json": tauri,
  "Cargo.toml": cargoVersion,
  "Cargo.lock": lockVersion,
};

const missing = Object.entries(versions).filter(([, v]) => !v).map(([f]) => f);
if (missing.length > 0) {
  console.error(`无法读取版本号：${missing.join(", ")}`);
  process.exit(1);
}

const expected = tag ?? desktopPkg;
let failed = false;
for (const [file, value] of Object.entries(versions)) {
  if (value !== expected) {
    console.error(`${file} 版本 (${value}) 与期望 (${expected}) 不一致`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
