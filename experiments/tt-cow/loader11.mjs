// Node-only validation of the same source overlay as the isolated Edge bundle.
import {registerHooks} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {sha,transform11} from './build11.mjs';
const files=new Map(['../../src/v3/foundation-domain.js','../../src/v3/foundation-runtime.js']
  .map(f=>[pathToFileURL(resolve(f)).href,f]));
const prior=JSON.parse(readFileSync('measurements-round10.json'));
registerHooks({load(url,ctx,next){
  const result=next(url,ctx),f=files.get(url);
  if(!f)return result;
  const bytes=readFileSync(fileURLToPath(url));
  assert.equal(sha(bytes),prior.sources[f]);
  return {...result,source:transform11(bytes.toString('utf8'),f,process.env.LAB11_COMPARE==='1'?'browser':'test')};
}});
