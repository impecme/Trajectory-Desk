import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const root=new URL("../",import.meta.url);
const read=name=>readFile(new URL(name,root),"utf8");
const meta=JSON.parse(await read("package.json"));
const bundle=new URL("src-tauri/target/release/bundle/nsis/",root);
const config=JSON.parse(await readFile(new URL("src-tauri/tauri.conf.json",root),"utf8"));
const lock=JSON.parse(await read("package-lock.json"));
const cargo=(await read("src-tauri/Cargo.toml")).match(/^version\s*=\s*"([^"]+)"/m)?.[1];
const cargoLock=(await read("src-tauri/Cargo.lock")).match(/^name = "harness-trajectory-viewer"\r?\nversion = "([^"]+)"/m)?.[1];
if(!/^\d+\.\d+\.\d+$/.test(meta.version) ||
   ![config.version,lock.version,lock.packages[""].version,cargo,cargoLock].every(v=>v===meta.version))
  throw Error("请统一 package.json、Tauri、Cargo 和两个锁文件中的版本号");
const installer=config.productName+"_"+config.version+"_x64-setup.exe";
const folder=new URL("release/",root);await mkdir(folder,{recursive:true});
const output=new URL(config.productName.replaceAll(" ", "-")+"-"+meta.version+"-x64-setup.exe",folder);
await copyFile(new URL(installer,bundle),output);
async function hash(url){
  return createHash("sha256").update(await readFile(url)).digest("hex");
}
const sha256=await hash(output);
if(sha256!==await hash(new URL(installer,bundle)))throw Error("安装包复制后校验失败");
const files=(await read("scripts/release-files.txt")).trim().split(/\r?\n/);
const inputs={};
for(const name of files){
  if(/^(?:web\/|src-tauri\/|package(?:-lock)?\.json$|scripts\/build-frontend\.mjs$)/.test(name))
    inputs[name]=await hash(new URL(name,root));
}
await writeFile(new URL("build-receipt.json",folder),JSON.stringify({version:meta.version,sha256,inputs},null,2)+"\n");
console.log(fileURLToPath(output),sha256);
