// Node-only validation of the same source overlay as the isolated Edge bundle.
import {registerHooks} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {targets,transform12} from './build12.mjs';
const files=new Map(targets.filter(f=>f.endsWith('.js'))
  .map(f=>[pathToFileURL(resolve(f)).href,f]));
registerHooks({load(url,ctx,next){
  const result=next(url,ctx),f=files.get(url);
  if(!f)return result;
  const bytes=readFileSync(fileURLToPath(url));
  return {...result,source:transform12(bytes.toString('utf8'),f,process.env.LAB11_COMPARE==='1'?'browser':'test')};
}});
