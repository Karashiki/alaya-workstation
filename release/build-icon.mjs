// Developer-only export. The application and the release builder use the
// committed icons and don't depend on sharp.
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const sharp=createRequire(import.meta.url)(process.env.ALAYA_SHARP_PATH || 'sharp');
const folder=join(import.meta.dirname,'..','public');
const svg=readFileSync(join(folder,'brand.svg'));
const png=size=>sharp(svg).resize(size,size).png({compressionLevel:9}).toBuffer();
const sizes=[16,24,32,48,64,128,256];
const header=Buffer.alloc(6+16*sizes.length);
header.writeUInt16LE(1,2);
header.writeUInt16LE(sizes.length,4);
const chunks=[header];
let offset=header.length;
for(const [i,size] of sizes.entries()) {
  const data=await png(size);
  const start=6+i*16;
  // ICO stores 256 as zero, and permits one complete PNG per size.
  header[start]=header[start+1]=size%256;
  header.writeUInt16LE(1,start+4);
  header.writeUInt16LE(32,start+6);
  header.writeUInt32LE(data.length,start+8);
  header.writeUInt32LE(offset,start+12);
  chunks.push(data);
  offset+=data.length;
}
writeFileSync(join(folder,'alaya.ico'),Buffer.concat(chunks));
writeFileSync(join(folder,'alaya.png'),await png(1024));
