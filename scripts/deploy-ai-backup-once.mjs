import fs from "node:fs"; import path from "node:path";
const original=fs.rmSync; const kept=[];
fs.rmSync=function(p,o){ if(o?.recursive){const v=path.resolve(String(p));if(path.dirname(v)===process.env.TMPDIR && path.basename(v).startsWith('nku-backup-check-')){kept.push(v);return;}throw new Error('UNAPPROVED_RECURSIVE_DELETE');}return original.call(fs,p,o);};
const {backupCommunitySupportBaseline}=await import('./backup-community-support-baseline.mjs');
const receipt=backupCommunitySupportBaseline(); console.log(JSON.stringify({...receipt,retainedVerificationDirectories:kept}));
