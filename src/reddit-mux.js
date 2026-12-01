// SaveKit for Reddit: joins a v.redd.it video's separate video and audio tracks into one MP4.
//
// v.redd.it keeps video and audio in separate fragmented MP4s. This joins them without
// re-encoding: the audio track goes into the video's moov, then both files' moof+mdat
// fragments are written in time order. trun data offsets are relative to their moof
// (default-base-is-moof), so the fragments can be copied as they are.
(() => {
  'use strict';
  if (globalThis.SaveKitMux) return;

  const TFHD_BASE_DATA_OFFSET = 0x000001;

  function readBoxes(bytes, start = 0, end = bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxes = [];

    for (let pos = start; pos + 8 <= end; ) {
      let size = view.getUint32(pos);
      let headerSize = 8;
      if (size === 1) {
        size = Number(view.getBigUint64(pos + 8));
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos; // size 0 = runs to the end of the file
      }
      if (size < headerSize || pos + size > end) throw new Error('Corrupt MP4');

      boxes.push({ type: String.fromCharCode(...bytes.subarray(pos + 4, pos + 8)), start: pos, size, headerSize });
      pos += size;
    }
    return boxes;
  }

  const childBoxes = (bytes, box) => readBoxes(bytes, box.start + box.headerSize, box.start + box.size);
  const boxBytes = (bytes, box) => bytes.subarray(box.start, box.start + box.size);

  function requireBox(boxes, type) {
    const box = boxes.find((b) => b.type === type);
    if (!box) throw new Error(`No ${type} box in the MP4`);
    return box;
  }

  function makeBox(type, parts) {
    const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);

    let pos = 8;
    for (const part of parts) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  }

  // Writes a uint32 at box.start + offset. It changes the input buffer, which exists only for this merge.
  function setUint32(bytes, box, offset, value) {
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(box.start + offset, value);
  }

  function getTrack(bytes, moov) {
    const trak = requireBox(childBoxes(bytes, moov), 'trak');
    const kids = childBoxes(bytes, trak);
    const mdhd = requireBox(childBoxes(bytes, requireBox(kids, 'mdia')), 'mdhd');
    return { trak, tkhd: requireBox(kids, 'tkhd'), mdhd };
  }

  // Version 0 and 1 put the fields at different offsets (v1 has 64-bit creation/modification times).
  function trackIdOffset(bytes, tkhd) {
    return bytes[tkhd.start + 8] === 1 ? 28 : 20;
  }

  function readTimescale(bytes, mdhd) {
    const offset = bytes[mdhd.start + 8] === 1 ? 28 : 20;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(mdhd.start + offset);
  }

  function readFragments(bytes, timescale) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const top = readBoxes(bytes);
    const fragments = [];

    top.forEach((moof, i) => {
      if (moof.type !== 'moof') return;
      const mdat = top[i + 1];
      if (mdat?.type !== 'mdat') throw new Error('No mdat after a moof');

      const traf = requireBox(childBoxes(bytes, moof), 'traf');
      const trafKids = childBoxes(bytes, traf);
      const tfhd = requireBox(trafKids, 'tfhd');
      const tfdt = requireBox(trafKids, 'tfdt');

      if (view.getUint32(tfhd.start + 8) & TFHD_BASE_DATA_OFFSET) {
        throw new Error("Can't merge an MP4 that uses absolute data offsets");
      }

      const decodeTime =
        bytes[tfdt.start + 8] === 1 ? Number(view.getBigUint64(tfdt.start + 12)) : view.getUint32(tfdt.start + 12);

      fragments.push({
        bytes,
        moof,
        mdat,
        tfhd,
        mfhd: requireBox(childBoxes(bytes, moof), 'mfhd'),
        time: decodeTime / timescale,
      });
    });

    if (!fragments.length) throw new Error('The MP4 is not fragmented');
    return fragments;
  }

  // Returns Blob parts (ftyp, moov, then the moof/mdat pairs), so the whole file never has to
  // be copied into one buffer.
  function mergeVideoAudio(videoBytes, audioBytes) {
    const videoTop = readBoxes(videoBytes);
    const audioTop = readBoxes(audioBytes);
    const videoMoov = requireBox(videoTop, 'moov');
    const audioMoov = requireBox(audioTop, 'moov');
    const videoTrack = getTrack(videoBytes, videoMoov);
    const audioTrack = getTrack(audioBytes, audioMoov);

    const videoTrackId = new DataView(videoBytes.buffer, videoBytes.byteOffset, videoBytes.byteLength).getUint32(
      videoTrack.tkhd.start + trackIdOffset(videoBytes, videoTrack.tkhd)
    );
    const audioTrackId = videoTrackId + 1; // both files use track id 1, so audio needs a new one

    const videoFragments = readFragments(videoBytes, readTimescale(videoBytes, videoTrack.mdhd));
    const audioFragments = readFragments(audioBytes, readTimescale(audioBytes, audioTrack.mdhd));

    setUint32(audioBytes, audioTrack.tkhd, trackIdOffset(audioBytes, audioTrack.tkhd), audioTrackId);
    const audioTrex = requireBox(childBoxes(audioBytes, requireBox(childBoxes(audioBytes, audioMoov), 'mvex')), 'trex');
    setUint32(audioBytes, audioTrex, 12, audioTrackId);

    const moovParts = [];
    for (const child of childBoxes(videoBytes, videoMoov)) {
      if (child.type === 'mvhd') {
        setUint32(videoBytes, child, child.size - 4, audioTrackId + 1); // next_track_ID is mvhd's last field
        moovParts.push(boxBytes(videoBytes, child));
      } else if (child.type === 'trak') {
        moovParts.push(boxBytes(videoBytes, child), boxBytes(audioBytes, audioTrack.trak));
      } else if (child.type === 'mvex') {
        moovParts.push(
          makeBox('mvex', [
            ...childBoxes(videoBytes, child).map((kid) => boxBytes(videoBytes, kid)),
            boxBytes(audioBytes, audioTrex),
          ])
        );
      } else {
        moovParts.push(boxBytes(videoBytes, child));
      }
    }

    for (const { bytes, tfhd } of audioFragments) setUint32(bytes, tfhd, 12, audioTrackId);

    // Time order, so a player gets both tracks side by side. Sequence numbers must keep
    // increasing through the whole file.
    const fragments = [...videoFragments, ...audioFragments].sort((a, b) => a.time - b.time);
    fragments.forEach(({ bytes, mfhd }, i) => setUint32(bytes, mfhd, 12, i + 1));

    return [
      boxBytes(videoBytes, requireBox(videoTop, 'ftyp')),
      makeBox('moov', moovParts),
      ...fragments.flatMap(({ bytes, moof, mdat }) => [boxBytes(bytes, moof), boxBytes(bytes, mdat)]),
    ];
  }

  globalThis.SaveKitMux = Object.freeze({ mergeVideoAudio });
})();
