import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";

// 확인한 원본에만 적용한다. 실행 중 데몬이나 기존 릴리스를 수정하지 않는다.
const output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw new Error("절대 경로의 출력 디렉터리를 지정하세요.");
const serverRoot = process.argv[3] ?? "/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/server/dist/server/server";
const file = path.join(serverRoot, "agent/providers/codex-app-server-agent.js");
const expected = "137028b004cc6067c1b52005106d8bd4bc18fc3fecf07b4ddd96a9ff98fe3a7f";
const hash = value => createHash("sha256").update(value).digest("hex");
if (hash(await fs.readFile(file)) !== expected) throw new Error("지원하지 않는 Paseo 원본입니다.");
const source = await fs.readFile(new URL("../server/codex-goal-capabilities.ts", import.meta.url), "utf8");
const result = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }, reportDiagnostics: true });
if (result.diagnostics?.length) throw new Error("Goal 기능 복구 모듈 컴파일에 실패했습니다.");
await fs.mkdir(output, { recursive: true, mode: 0o700 });
const helper = "codex-goal-capabilities.mjs", preload = "codex-goal-capabilities-preload.cjs";
await fs.writeFile(path.join(output, helper), result.outputText, { flag: "wx", mode: 0o600 });
const bootstrap = `'use strict';
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto'),{pathToFileURL}=require('node:url'),{registerHooks}=require('node:module');
const file=${JSON.stringify(file)},helper=path.join(__dirname,${JSON.stringify(helper)});
const hash=v=>createHash('sha256').update(v).digest('hex');let hook;
module.exports.install=function(){
 if(hook)return true;
 if(hash(fs.readFileSync(file))!==${JSON.stringify(expected)}||hash(fs.readFileSync(helper))!==${JSON.stringify(hash(result.outputText))})throw Error('Goal 기능 복구 모듈 지문 불일치');
 const target=pathToFileURL(file).href,helperURL=pathToFileURL(helper).href;
 hook=registerHooks({load(url,context,next){const loaded=next(url,context);if(url!==target)return loaded;
 const source=typeof loaded.source==='string'?loaded.source:Buffer.from(loaded.source).toString('utf8');
 return {...loaded,source:'import {installCodexGoalCapabilities as localFixGoalCapabilities} from '+JSON.stringify(helperURL)+';\\n'+source+'\\nlocalFixGoalCapabilities(CodexAppServerAgentClient,CodexAppServerAgentSession);\\n'};}});return true;
};
`;
await fs.writeFile(path.join(output, preload), bootstrap, { flag: "wx", mode: 0o600 });
await fs.writeFile(path.join(output, "codex-goal-capabilities-manifest.json"), JSON.stringify({ paseo: "0.15.3", file, sourceHash: expected,
  helperHash: hash(result.outputText), preloadHash: hash(bootstrap) }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ generated: true, output, helperHash: hash(result.outputText) }));
