/**
 * Low-level COM / Media Foundation helpers for the H.264 encoder MFT.
 *
 * Drives IMF* objects through vtables the way @bun-win32/mfplat documents
 * (see mfplat-platform-probe / mft-transform-census examples).
 */
import { dlopen, FFIType, linkSymbols } from 'bun:ffi';
import Mfplat, {
  MF_VERSION,
  MFMediaType_Video,
  MFStartupFlags,
  MFVideoFormat_H264,
  MFVideoFormat_NV12,
} from '@bun-win32/mfplat';
import { bufferPtr } from '../utils';

const POINTER_SIZE = 8;
const RELEASE_OFFSET = 0x10;
const RPC_E_CHANGED_MODE = 0x80010106;

/** CLSID_CMSH264EncoderMFT — wmcodecdsp.h */
export const CLSID_CMSH264EncoderMFT = '6ca50344-051a-4ded-9779-a43305165e35';
/** IID_IMFTransform */
export const IID_IMFTransform = 'bf94c121-5b05-4e6f-8000-ba598961414d';

// IMFAttributes vtable (after IUnknown)
const ATTR_GET_UINT32 = 0x38;
const ATTR_GET_BLOB_SIZE = 0x70;
const ATTR_GET_BLOB = 0x78;
const ATTR_SET_UINT32 = 0xa8;
const ATTR_SET_UINT64 = 0xb0;
const ATTR_SET_GUID = 0xc0;

// IMFSample adds after IMFAttributes.
// Empirically verified on this Windows build: AddBuffer is at 0x150 (index 42).
const SAMPLE_SET_TIME = 0x120; // index 36
const SAMPLE_SET_DURATION = 0x130; // index 38
const SAMPLE_GET_BUFFER_BY_INDEX = 0x140; // index 40
const SAMPLE_CONVERT_CONTIGUOUS = 0x148; // index 41
const SAMPLE_ADD_BUFFER = 0x150; // index 42

// IMFMediaBuffer
const BUF_LOCK = 0x18;
const BUF_UNLOCK = 0x20;
const BUF_SET_CURRENT_LENGTH = 0x30;

// IMFTransform
const XF_GET_STREAM_COUNT = 0x20; // index 4
const XF_GET_STREAM_IDS = 0x28; // index 5
const XF_GET_OUTPUT_STREAM_INFO = 0x38;
const XF_GET_ATTRIBUTES = 0x40;
const XF_SET_INPUT_TYPE = 0x78;
const XF_SET_OUTPUT_TYPE = 0x80;
const XF_PROCESS_MESSAGE = 0xb8;
const XF_PROCESS_INPUT = 0xc0;
const XF_PROCESS_OUTPUT = 0xc8;

export const MF_MT_MAJOR_TYPE = '48eba18e-f8c9-4687-bf11-0a74c9f96a8f';
export const MF_MT_SUBTYPE = 'f7e34c9a-42e8-4714-b74b-cb29d72c35e5';
export const MF_MT_FRAME_SIZE = '1652c33d-d6b2-4012-b834-72030849a37d';
export const MF_MT_FRAME_RATE = 'c459a2e8-3d2c-4e44-b132-fee5156c7bb0';
export const MF_MT_AVG_BITRATE = '20332624-fb0d-4d9e-bd0d-cbf6786c102e';
export const MF_MT_INTERLACE_MODE = 'e2724bb8-e676-4806-b4b2-a8d6efb44ccd';
export const MF_MT_PIXEL_ASPECT_RATIO = 'c6376a1e-8d0a-4027-be45-6d9a0ad39bb6';
export const MF_MT_ALL_SAMPLES_INDEPENDENT = 'c9173739-5e56-461c-b713-46fb995cb95f';
export const MF_MT_MPEG2_PROFILE = 'ad76a80b-2d5c-4e0d-8212-9318260a896d';
export const MF_MT_MPEG_SEQUENCE_HEADER = '3c036de7-3ad0-4c9e-9216-ee6d6ac21cb3';
export const MF_MT_DEFAULT_STRIDE = '644b4e48-1eeb-4fab-83e1-e9358d9d604a';
export const MF_LOW_LATENCY = '9c27891a-ed7a-40e1-88e8-b22727a024ee';
export const MFSampleExtension_CleanPoint = '9cdf01d8-a0f0-43ba-b077-eaaadfa17663';

export const eAVEncH264VProfile_Base = 66;
export const eAVEncH264VProfile_Main = 77;
export const eAVEncH264VProfile_High = 100;
/** CODECAPI_AVEncVideoForceKeyFrame */
export const CODECAPI_AVEncVideoForceKeyFrame = '398c1b98-8353-475a-9ef2-8f265d2603f2';
/** IID_ICodecAPI */
export const IID_ICodecAPI = '901db4c7-31ce-41a2-85dc-8fa0bf41b8da';
export const MFVideoInterlace_Progressive = 2;
export const MFT_MESSAGE_COMMAND_FLUSH = 0;
export const MFT_MESSAGE_NOTIFY_BEGIN_STREAMING = 0x10000000;
export const MFT_MESSAGE_NOTIFY_START_OF_STREAM = 0x10000001;
export const MFT_MESSAGE_COMMAND_DRAIN = 3;
export const MFT_OUTPUT_STREAM_PROVIDES_SAMPLES = 0x00000001;
export const MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES = 0x00000002;
export const MF_E_TRANSFORM_NEED_MORE_INPUT = 0xc00d6d72;
export const MF_E_NOTACCEPTING = 0xc00d6d74;
export const MF_E_INVALIDSTREAMNUMBER = 0xc00d36b1;
export const CLSCTX_INPROC_SERVER = 0x1;
export const COINIT_MULTITHREADED = 0x0;

const kernel32 = dlopen('kernel32.dll', {
  GetCurrentProcess: { args: [], returns: FFIType.u64 },
  ReadProcessMemory: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
});

const ole32 = dlopen('ole32.dll', {
  CoInitializeEx: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  CoUninitialize: { args: [], returns: FFIType.void },
  CoCreateInstance: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
});

const currentProcess = kernel32.symbols.GetCurrentProcess();

/** Pack a GUID string into a 16-byte little-endian buffer (Windows GUID layout). */
export function guidBytes(value: string): Buffer {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(
    value
  );
  if (match === null) throw new Error(`Invalid GUID: ${value}`);
  const [, d1, d2, d3, d4High, d4Low] = match;
  const buffer = Buffer.alloc(16);
  buffer.writeUInt32LE(parseInt(d1, 16), 0);
  buffer.writeUInt16LE(parseInt(d2, 16), 4);
  buffer.writeUInt16LE(parseInt(d3, 16), 6);
  const data4 = `${d4High}${d4Low}`;
  for (let i = 0; i < 8; i++) buffer[8 + i] = parseInt(data4.slice(i * 2, i * 2 + 2), 16);
  return buffer;
}

/** Format an HRESULT for logs. */
export function formatHResult(hr: number): string {
  return `0x${(hr >>> 0).toString(16).padStart(8, '0')}`;
}

function readPointerAt(address: bigint): bigint {
  const buffer = Buffer.alloc(POINTER_SIZE);
  const ok = kernel32.symbols.ReadProcessMemory(
    currentProcess,
    address,
    bufferPtr(buffer),
    BigInt(POINTER_SIZE),
    null
  );
  if (ok === 0) throw new Error(`ReadProcessMemory failed at 0x${address.toString(16)}`);
  return buffer.readBigUInt64LE(0);
}

function vtableFn(object: bigint, offset: number): bigint {
  const vtable = readPointerAt(object);
  return readPointerAt(vtable + BigInt(offset));
}

/** Call IUnknown::Release on a COM pointer. */
export function release(object: bigint): void {
  if (object === 0n) return;
  const fn = vtableFn(object, RELEASE_OFFSET);
  const lib = linkSymbols({
    Release: { args: [FFIType.u64], ptr: fn, returns: FFIType.u32 },
  });
  try {
    lib.symbols.Release(object);
  } finally {
    lib.close();
  }
}

function checkHr(hr: number, what: string): void {
  if (hr < 0) throw new Error(`${what} failed: ${formatHResult(hr)}`);
}

/** Initialise COM (MTA) + Media Foundation. Safe to call once. */
export function startupMf(): void {
  Mfplat.Preload([
    'MFStartup',
    'MFShutdown',
    'MFCreateMediaType',
    'MFCreateSample',
    'MFCreateMemoryBuffer',
  ]);

  const coHr = ole32.symbols.CoInitializeEx(null, COINIT_MULTITHREADED);
  if (coHr < 0 && coHr >>> 0 !== RPC_E_CHANGED_MODE) {
    throw new Error(`CoInitializeEx failed: ${formatHResult(coHr)}`);
  }

  const mfHr = Mfplat.MFStartup(MF_VERSION, MFStartupFlags.MFSTARTUP_LITE);
  checkHr(mfHr, 'MFStartup');
}

/**
 * Ask the H.264 MFT for an IDR on the next encoded frame via ICodecAPI.
 * CODECAPI_AVEncVideoForceKeyFrame — VARIANT VT_UI4 = 1.
 */
export function codecApiForceKeyframe(transform: bigint): boolean {
  const qiFn = vtableFn(transform, 0x0); // IUnknown::QueryInterface
  const qiLib = linkSymbols({
    QueryInterface: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
      ptr: qiFn,
      returns: FFIType.i32,
    },
  });
  const iid = guidBytes(IID_ICodecAPI);
  const out = Buffer.alloc(POINTER_SIZE);
  try {
    const hr = qiLib.symbols.QueryInterface(transform, bufferPtr(iid), bufferPtr(out));
    if (hr < 0) {
      console.warn('[encoder] ICodecAPI unavailable:', formatHResult(hr));
      return false;
    }
  } finally {
    qiLib.close();
  }

  const codecApi = out.readBigUInt64LE(0);
  if (codecApi === 0n) return false;

  try {
    // ICodecAPI::SetValue is vtable index 9 (after IUnknown + 6 methods) → offset 0x48
    const setFn = vtableFn(codecApi, 0x48);
    const setLib = linkSymbols({
      SetValue: {
        args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
        ptr: setFn,
        returns: FFIType.i32,
      },
    });
    try {
      const prop = guidBytes(CODECAPI_AVEncVideoForceKeyFrame);
      // VARIANT on x64: vt(u16) + 3x reserved(u16) + ulVal(u32) at offset 8
      const variant = Buffer.alloc(24);
      variant.writeUInt16LE(19, 0); // VT_UI4
      variant.writeUInt32LE(1, 8);
      const hr = setLib.symbols.SetValue(codecApi, bufferPtr(prop), bufferPtr(variant));
      // Inbox CMSH264EncoderMFT often returns E_NOTIMPL — GOP interval still emits IDRs
      if (hr < 0) return false;
      return true;
    } finally {
      setLib.close();
    }
  } finally {
    release(codecApi);
  }
}

/** Create CLSID_CMSH264EncoderMFT as IMFTransform. */
export function createH264Encoder(): bigint {
  const clsid = guidBytes(CLSID_CMSH264EncoderMFT);
  const iid = guidBytes(IID_IMFTransform);
  const out = Buffer.alloc(POINTER_SIZE);
  const hr = ole32.symbols.CoCreateInstance(
    bufferPtr(clsid),
    null,
    CLSCTX_INPROC_SERVER,
    bufferPtr(iid),
    bufferPtr(out)
  );
  checkHr(hr, 'CoCreateInstance(CLSID_CMSH264EncoderMFT)');
  const obj = out.readBigUInt64LE(0);
  if (obj === 0n) throw new Error('CoCreateInstance returned null IMFTransform');
  return obj;
}

/** MFCreateMediaType → IMFMediaType pointer. */
export function createMediaType(): bigint {
  const out = Buffer.alloc(POINTER_SIZE);
  checkHr(Mfplat.MFCreateMediaType(bufferPtr(out)), 'MFCreateMediaType');
  return out.readBigUInt64LE(0);
}

/** MFCreateSample → IMFSample pointer. */
export function createSample(): bigint {
  const out = Buffer.alloc(POINTER_SIZE);
  checkHr(Mfplat.MFCreateSample(bufferPtr(out)), 'MFCreateSample');
  return out.readBigUInt64LE(0);
}

/** MFCreateMemoryBuffer → IMFMediaBuffer pointer. */
export function createMemoryBuffer(size: number): bigint {
  const out = Buffer.alloc(POINTER_SIZE);
  checkHr(Mfplat.MFCreateMemoryBuffer(size, bufferPtr(out)), 'MFCreateMemoryBuffer');
  return out.readBigUInt64LE(0);
}

export function setUint32(obj: bigint, key: string, value: number): void {
  const fn = vtableFn(obj, ATTR_SET_UINT32);
  const lib = linkSymbols({
    SetUINT32: { args: [FFIType.u64, FFIType.ptr, FFIType.u32], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(lib.symbols.SetUINT32(obj, bufferPtr(guidBytes(key)), value), 'SetUINT32');
  } finally {
    lib.close();
  }
}

export function setUint64(obj: bigint, key: string, value: bigint): void {
  const fn = vtableFn(obj, ATTR_SET_UINT64);
  const lib = linkSymbols({
    SetUINT64: { args: [FFIType.u64, FFIType.ptr, FFIType.u64], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(lib.symbols.SetUINT64(obj, bufferPtr(guidBytes(key)), value), 'SetUINT64');
  } finally {
    lib.close();
  }
}

export function setGuid(obj: bigint, key: string, value: string): void {
  const fn = vtableFn(obj, ATTR_SET_GUID);
  const lib = linkSymbols({
    SetGUID: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(
      lib.symbols.SetGUID(obj, bufferPtr(guidBytes(key)), bufferPtr(guidBytes(value))),
      'SetGUID'
    );
  } finally {
    lib.close();
  }
}

export function getUint32(obj: bigint, key: string): number | null {
  const fn = vtableFn(obj, ATTR_GET_UINT32);
  const lib = linkSymbols({
    GetUINT32: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr], ptr: fn, returns: FFIType.i32 },
  });
  try {
    const out = Buffer.alloc(4);
    const hr = lib.symbols.GetUINT32(obj, bufferPtr(guidBytes(key)), bufferPtr(out));
    if (hr < 0) return null;
    return out.readUInt32LE(0);
  } finally {
    lib.close();
  }
}

/** Read an MF blob attribute (e.g. MF_MT_MPEG_SEQUENCE_HEADER). */
export function getBlob(obj: bigint, key: string): Uint8Array | null {
  const sizeFn = vtableFn(obj, ATTR_GET_BLOB_SIZE);
  const blobFn = vtableFn(obj, ATTR_GET_BLOB);
  const sizeLib = linkSymbols({
    GetBlobSize: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
      ptr: sizeFn,
      returns: FFIType.i32,
    },
  });
  const keyBuf = guidBytes(key);
  try {
    const sizeOut = Buffer.alloc(4);
    const sizeHr = sizeLib.symbols.GetBlobSize(obj, bufferPtr(keyBuf), bufferPtr(sizeOut));
    if (sizeHr < 0) return null;
    const size = sizeOut.readUInt32LE(0);
    if (size === 0) return null;

    const data = Buffer.alloc(size);
    const blobLib = linkSymbols({
      GetBlob: {
        args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
        ptr: blobFn,
        returns: FFIType.i32,
      },
    });
    try {
      const written = Buffer.alloc(4);
      const hr = blobLib.symbols.GetBlob(
        obj,
        bufferPtr(keyBuf),
        bufferPtr(data),
        size,
        bufferPtr(written)
      );
      if (hr < 0) return null;
      return new Uint8Array(data.subarray(0, written.readUInt32LE(0) || size));
    } finally {
      blobLib.close();
    }
  } finally {
    sizeLib.close();
  }
}

export function packFrameSize(width: number, height: number): bigint {
  return (BigInt(width) << 32n) | BigInt(height);
}

export function packRatio(num: number, den: number): bigint {
  return (BigInt(num) << 32n) | BigInt(den);
}

/** Configure a video media type (H.264 or NV12). */
export function configureVideoType(
  mediaType: bigint,
  subtype: string,
  width: number,
  height: number,
  fps: number,
  bitrate?: number
): void {
  setGuid(mediaType, MF_MT_MAJOR_TYPE, MFMediaType_Video);
  setGuid(mediaType, MF_MT_SUBTYPE, subtype);
  setUint64(mediaType, MF_MT_FRAME_SIZE, packFrameSize(width, height));
  setUint64(mediaType, MF_MT_FRAME_RATE, packRatio(fps, 1));
  setUint64(mediaType, MF_MT_PIXEL_ASPECT_RATIO, packRatio(1, 1));
  setUint32(mediaType, MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  if (subtype === MFVideoFormat_H264 && bitrate !== undefined) {
    setUint32(mediaType, MF_MT_AVG_BITRATE, bitrate);
    // Baseline tops out around 720p on the inbox encoder; Main covers 1080p
    const profile = width * height > 1280 * 720 ? eAVEncH264VProfile_Main : eAVEncH264VProfile_Base;
    setUint32(mediaType, MF_MT_MPEG2_PROFILE, profile);
  }
  if (subtype === MFVideoFormat_NV12) {
    setUint32(mediaType, MF_MT_ALL_SAMPLES_INDEPENDENT, 1);
    // Positive stride = top-down; NV12 Y plane stride equals width
    setUint32(mediaType, MF_MT_DEFAULT_STRIDE, width);
  }
}

export { MFMediaType_Video, MFVideoFormat_H264, MFVideoFormat_NV12 };

export function transformSetOutputType(transform: bigint, mediaType: bigint): void {
  const fn = vtableFn(transform, XF_SET_OUTPUT_TYPE);
  const lib = linkSymbols({
    SetOutputType: {
      args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.u32],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    checkHr(lib.symbols.SetOutputType(transform, 0, mediaType, 0), 'SetOutputType');
  } finally {
    lib.close();
  }
}

export function transformSetInputType(transform: bigint, mediaType: bigint): void {
  const fn = vtableFn(transform, XF_SET_INPUT_TYPE);
  const lib = linkSymbols({
    SetInputType: {
      args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.u32],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    checkHr(lib.symbols.SetInputType(transform, 0, mediaType, 0), 'SetInputType');
  } finally {
    lib.close();
  }
}

export function transformGetAttributes(transform: bigint): bigint {
  const fn = vtableFn(transform, XF_GET_ATTRIBUTES);
  const lib = linkSymbols({
    GetAttributes: { args: [FFIType.u64, FFIType.ptr], ptr: fn, returns: FFIType.i32 },
  });
  try {
    const out = Buffer.alloc(POINTER_SIZE);
    checkHr(lib.symbols.GetAttributes(transform, bufferPtr(out)), 'GetAttributes');
    return out.readBigUInt64LE(0);
  } finally {
    lib.close();
  }
}

export function transformGetOutputStreamInfo(
  transform: bigint,
  streamId = 0
): { flags: number; size: number } {
  // MFT_OUTPUT_STREAM_INFO: cbSize(4) + cbAlignment(4) + dwFlags(4)
  const info = Buffer.alloc(32);
  const fn = vtableFn(transform, XF_GET_OUTPUT_STREAM_INFO);
  const lib = linkSymbols({
    GetOutputStreamInfo: {
      args: [FFIType.u64, FFIType.u32, FFIType.ptr],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    checkHr(
      lib.symbols.GetOutputStreamInfo(transform, streamId, bufferPtr(info)),
      'GetOutputStreamInfo'
    );
    return {
      size: info.readUInt32LE(0),
      flags: info.readUInt32LE(8),
    };
  } finally {
    lib.close();
  }
}

/** Read input/output stream IDs (falls back to [0]/[0] when the MFT uses fixed ids). */
export function transformGetStreamIds(transform: bigint): {
  inputIds: number[];
  outputIds: number[];
} {
  const countFn = vtableFn(transform, XF_GET_STREAM_COUNT);
  const idsFn = vtableFn(transform, XF_GET_STREAM_IDS);
  const countLib = linkSymbols({
    GetStreamCount: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
      ptr: countFn,
      returns: FFIType.i32,
    },
  });
  try {
    const inCount = Buffer.alloc(4);
    const outCount = Buffer.alloc(4);
    const countHr = countLib.symbols.GetStreamCount(
      transform,
      bufferPtr(inCount),
      bufferPtr(outCount)
    );
    if (countHr < 0) return { inputIds: [0], outputIds: [0] };
    const nIn = inCount.readUInt32LE(0);
    const nOut = outCount.readUInt32LE(0);
    if (nIn === 0 && nOut === 0) return { inputIds: [0], outputIds: [0] };

    const inIds = Buffer.alloc(Math.max(1, nIn) * 4);
    const outIds = Buffer.alloc(Math.max(1, nOut) * 4);
    const idsLib = linkSymbols({
      GetStreamIDs: {
        args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        ptr: idsFn,
        returns: FFIType.i32,
      },
    });
    try {
      const idsHr = idsLib.symbols.GetStreamIDs(
        transform,
        nIn,
        bufferPtr(inIds),
        nOut,
        bufferPtr(outIds)
      );
      if (idsHr < 0) return { inputIds: [0], outputIds: [0] };
      const inputIds: number[] = [];
      const outputIds: number[] = [];
      for (let i = 0; i < nIn; i++) inputIds.push(inIds.readUInt32LE(i * 4));
      for (let i = 0; i < nOut; i++) outputIds.push(outIds.readUInt32LE(i * 4));
      return {
        inputIds: inputIds.length ? inputIds : [0],
        outputIds: outputIds.length ? outputIds : [0],
      };
    } finally {
      idsLib.close();
    }
  } finally {
    countLib.close();
  }
}

export function transformProcessMessage(transform: bigint, message: number, param = 0n): void {
  const fn = vtableFn(transform, XF_PROCESS_MESSAGE);
  const lib = linkSymbols({
    ProcessMessage: {
      args: [FFIType.u64, FFIType.u32, FFIType.u64],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    checkHr(lib.symbols.ProcessMessage(transform, message, param), 'ProcessMessage');
  } finally {
    lib.close();
  }
}

export function transformProcessInput(transform: bigint, sample: bigint, streamId = 0): number {
  const fn = vtableFn(transform, XF_PROCESS_INPUT);
  const lib = linkSymbols({
    ProcessInput: {
      args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.u32],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    return lib.symbols.ProcessInput(transform, streamId, sample, 0);
  } finally {
    lib.close();
  }
}

/**
 * MFT_OUTPUT_DATA_BUFFER layout (x64, /Zp8):
 *   DWORD dwStreamID;          // 0
 *   DWORD padding;             // 4
 *   IMFSample* pSample;        // 8  (null when MFT provides samples)
 *   DWORD dwStatus;            // 16
 *   DWORD padding;             // 20
 *   IMFCollection* pEvents;    // 24
 * → 32 bytes
 */
export function transformProcessOutput(
  transform: bigint,
  outputSample: bigint,
  streamId = 0
): { hr: number; status: number; sample: bigint } {
  const buf = Buffer.alloc(32);
  buf.writeUInt32LE(streamId >>> 0, 0);
  buf.writeBigUInt64LE(outputSample, 8);
  buf.writeUInt32LE(0, 16);
  buf.writeBigUInt64LE(0n, 24);

  const statusOut = Buffer.alloc(4);
  const fn = vtableFn(transform, XF_PROCESS_OUTPUT);
  const lib = linkSymbols({
    ProcessOutput: {
      args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    const hr = lib.symbols.ProcessOutput(transform, 0, 1, bufferPtr(buf), bufferPtr(statusOut));
    return {
      hr,
      status: buf.readUInt32LE(16) || statusOut.readUInt32LE(0),
      sample: buf.readBigUInt64LE(8),
    };
  } finally {
    lib.close();
  }
}

export function sampleSetTime(sample: bigint, time100ns: bigint): void {
  const fn = vtableFn(sample, SAMPLE_SET_TIME);
  const lib = linkSymbols({
    SetSampleTime: { args: [FFIType.u64, FFIType.i64], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(lib.symbols.SetSampleTime(sample, time100ns), 'SetSampleTime');
  } finally {
    lib.close();
  }
}

export function sampleSetDuration(sample: bigint, duration100ns: bigint): void {
  const fn = vtableFn(sample, SAMPLE_SET_DURATION);
  const lib = linkSymbols({
    SetSampleDuration: { args: [FFIType.u64, FFIType.i64], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(lib.symbols.SetSampleDuration(sample, duration100ns), 'SetSampleDuration');
  } finally {
    lib.close();
  }
}

export function sampleAddBuffer(sample: bigint, buffer: bigint): void {
  const fn = vtableFn(sample, SAMPLE_ADD_BUFFER);
  const lib = linkSymbols({
    AddBuffer: { args: [FFIType.u64, FFIType.u64], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(lib.symbols.AddBuffer(sample, buffer), 'AddBuffer');
  } finally {
    lib.close();
  }
}

/** GetBufferByIndex — returns a buffer that must be Released. */
export function sampleGetBufferByIndex(sample: bigint, index = 0): bigint {
  const fn = vtableFn(sample, SAMPLE_GET_BUFFER_BY_INDEX);
  const lib = linkSymbols({
    GetBufferByIndex: {
      args: [FFIType.u64, FFIType.u32, FFIType.ptr],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    const out = Buffer.alloc(POINTER_SIZE);
    checkHr(lib.symbols.GetBufferByIndex(sample, index, bufferPtr(out)), 'GetBufferByIndex');
    return out.readBigUInt64LE(0);
  } finally {
    lib.close();
  }
}

/** SetCurrentLength on an IMFMediaBuffer. */
export function bufferSetCurrentLength(buffer: bigint, length: number): void {
  const fn = vtableFn(buffer, BUF_SET_CURRENT_LENGTH);
  const lib = linkSymbols({
    SetCurrentLength: { args: [FFIType.u64, FFIType.u32], ptr: fn, returns: FFIType.i32 },
  });
  try {
    checkHr(lib.symbols.SetCurrentLength(buffer, length), 'SetCurrentLength');
  } finally {
    lib.close();
  }
}

/** ConvertToContiguousBuffer — returns a new buffer that must be Released. */
export function sampleConvertToContiguous(sample: bigint): bigint {
  const fn = vtableFn(sample, SAMPLE_CONVERT_CONTIGUOUS);
  const lib = linkSymbols({
    ConvertToContiguousBuffer: {
      args: [FFIType.u64, FFIType.ptr],
      ptr: fn,
      returns: FFIType.i32,
    },
  });
  try {
    const out = Buffer.alloc(POINTER_SIZE);
    checkHr(
      lib.symbols.ConvertToContiguousBuffer(sample, bufferPtr(out)),
      'ConvertToContiguousBuffer'
    );
    return out.readBigUInt64LE(0);
  } finally {
    lib.close();
  }
}

const k32Write = dlopen('kernel32.dll', {
  WriteProcessMemory: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
});

/** Lock IMFMediaBuffer, copy bytes in, set length, unlock. */
export function bufferWrite(buffer: bigint, data: Uint8Array): void {
  const lockFn = vtableFn(buffer, BUF_LOCK);
  const unlockFn = vtableFn(buffer, BUF_UNLOCK);
  const setLenFn = vtableFn(buffer, BUF_SET_CURRENT_LENGTH);

  const lib = linkSymbols({
    Lock: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      ptr: lockFn,
      returns: FFIType.i32,
    },
    Unlock: { args: [FFIType.u64], ptr: unlockFn, returns: FFIType.i32 },
    SetCurrentLength: { args: [FFIType.u64, FFIType.u32], ptr: setLenFn, returns: FFIType.i32 },
  });
  try {
    const maxLen = Buffer.alloc(4);
    const curLen = Buffer.alloc(4);
    const ptrOut = Buffer.alloc(POINTER_SIZE);
    checkHr(
      lib.symbols.Lock(buffer, bufferPtr(ptrOut), bufferPtr(maxLen), bufferPtr(curLen)),
      'Lock'
    );
    const dest = ptrOut.readBigUInt64LE(0);
    if (dest === 0n) throw new Error('IMFMediaBuffer::Lock returned null');
    const capacity = maxLen.readUInt32LE(0);
    if (capacity < data.byteLength) {
      lib.symbols.Unlock(buffer);
      throw new Error(`IMFMediaBuffer too small: need ${data.byteLength}, have ${capacity}`);
    }
    const src = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const ok = k32Write.symbols.WriteProcessMemory(
      currentProcess,
      dest,
      bufferPtr(src),
      BigInt(src.byteLength),
      null
    );
    if (ok === 0) {
      lib.symbols.Unlock(buffer);
      throw new Error('WriteProcessMemory failed filling IMFMediaBuffer');
    }
    checkHr(lib.symbols.SetCurrentLength(buffer, data.byteLength), 'SetCurrentLength');
    checkHr(lib.symbols.Unlock(buffer), 'Unlock');
  } finally {
    lib.close();
  }
}

/** Lock IMFMediaBuffer and copy bytes out. */
export function bufferRead(buffer: bigint): Uint8Array {
  const lockFn = vtableFn(buffer, BUF_LOCK);
  const unlockFn = vtableFn(buffer, BUF_UNLOCK);
  const lib = linkSymbols({
    Lock: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      ptr: lockFn,
      returns: FFIType.i32,
    },
    Unlock: { args: [FFIType.u64], ptr: unlockFn, returns: FFIType.i32 },
  });
  try {
    const maxLen = Buffer.alloc(4);
    const curLen = Buffer.alloc(4);
    const ptrOut = Buffer.alloc(POINTER_SIZE);
    checkHr(
      lib.symbols.Lock(buffer, bufferPtr(ptrOut), bufferPtr(maxLen), bufferPtr(curLen)),
      'Lock'
    );
    const src = ptrOut.readBigUInt64LE(0);
    const length = curLen.readUInt32LE(0) || maxLen.readUInt32LE(0);
    const out = Buffer.alloc(length);
    const ok = kernel32.symbols.ReadProcessMemory(
      currentProcess,
      src,
      bufferPtr(out),
      BigInt(length),
      null
    );
    if (ok === 0) throw new Error('ReadProcessMemory failed reading IMFMediaBuffer');
    checkHr(lib.symbols.Unlock(buffer), 'Unlock');
    return new Uint8Array(out);
  } finally {
    lib.close();
  }
}
