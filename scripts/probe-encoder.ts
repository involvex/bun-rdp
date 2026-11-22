/**
 * Stepwise H.264 MFT probe — finds working sample time / buffer offsets.
 */
import { dlopen, FFIType, linkSymbols } from 'bun:ffi';
import { convertBGRAtoNV12 } from '../packages/encoder/index';
import * as com from '../packages/encoder/mf-com';

const log = (...a: unknown[]) => console.log(...a);

const kernel32 = dlopen('kernel32.dll', {
  GetCurrentProcess: { args: [], returns: FFIType.u64 },
  ReadProcessMemory: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
});
const proc = kernel32.symbols.GetCurrentProcess();
function readPtr(addr: bigint): bigint {
  const b = Buffer.alloc(8);
  kernel32.symbols.ReadProcessMemory(proc, addr, b.ptr, 8n, null);
  return b.readBigUInt64LE(0);
}

log('1 startup');
com.startupMf();
log('2 create encoder');
const transform = com.createH264Encoder();
log('3 types');
const outType = com.createMediaType();
com.configureVideoType(outType, com.MFVideoFormat_H264, 320, 240, 30, 500_000);
com.transformSetOutputType(transform, outType);
com.release(outType);
const inType = com.createMediaType();
com.configureVideoType(inType, com.MFVideoFormat_NV12, 320, 240, 30);
com.transformSetInputType(transform, inType);
com.release(inType);
const info = com.transformGetOutputStreamInfo(transform);
log('4 stream info', info);
com.transformProcessMessage(transform, com.MFT_MESSAGE_NOTIFY_BEGIN_STREAMING);
com.transformProcessMessage(transform, com.MFT_MESSAGE_NOTIFY_START_OF_STREAM);
log('5 streaming');

const bgra = new Uint8Array(320 * 240 * 4);
bgra.fill(200);
const nv12 = convertBGRAtoNV12(bgra, 320, 240);
log('6 nv12', nv12.length);

const sample = com.createSample();
const buffer = com.createMemoryBuffer(nv12.length);
log('7 buffer write');
com.bufferWrite(buffer, nv12);
log('8 buffer read');
const rb = com.bufferRead(buffer);
log('   roundtrip', rb.length, rb[0], rb[100]);
log('9 add buffer');
com.sampleAddBuffer(sample, buffer);

// Probe SetSampleTime offsets without hanging forever — skip if hr looks weird
const vt = readPtr(sample);
for (const off of [0x120, 0x128, 0x130, 0x138] as const) {
  const fn = readPtr(vt + BigInt(off));
  const lib = linkSymbols({
    F: { args: [FFIType.u64, FFIType.i64], ptr: fn, returns: FFIType.i32 },
  });
  const hr = lib.symbols.F(sample, 0n);
  log(`   set* offset 0x${off.toString(16)} hr=0x${(hr >>> 0).toString(16)}`);
  lib.close();
}

log('10 ProcessInput (no time set via helper)');
const inHr = com.transformProcessInput(transform, sample);
log(`   hr=0x${(inHr >>> 0).toString(16)}`);

const outSample = com.createSample();
const outBuf = com.createMemoryBuffer(Math.max(info.size, 65536));
com.sampleAddBuffer(outSample, outBuf);
log('11 ProcessOutput');
const po = com.transformProcessOutput(transform, outSample);
log(`   hr=0x${(po.hr >>> 0).toString(16)}`, 'status', po.status);

if (po.hr === 0) {
  const cont = com.sampleConvertToContiguous(po.sample || outSample);
  const data = com.bufferRead(cont);
  log('12 encoded', data.length, [...data.subarray(0, 20)]);
  com.release(cont);
}

log('done');
process.exit(0);
