// Safari can copy the full-range canvas tag to AVC metadata even when the
// encoded High Profile SPS omits VUI (H.264 defaults to limited range).
// Recognize only the single-SPS, progressive 4:2:0 configuration we export.
// Leave explicit color signaling and unfamiliar bitstreams alone.
export function hasImplicitAvcRange(description: AllowSharedBufferSource | undefined): boolean {
    if (!description) return false;
    const bytes = ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
        : new Uint8Array(description);
    if (bytes.length < 13) return false;
    if (bytes[0] !== 1 || (bytes[5] & 31) !== 1 || (bytes[8] & 31) !== 7 || bytes[9] !== 100) return false;
    const end = 8 + bytes[6] * 256 + bytes[7];
    if (end > bytes.length || end <= 12) return false;
    // Remove emulation prevention bytes (00 00 03) per H.264 7.3.1 across the RBSP.
    const payload: number[] = [];
    let zeroRun = 0;
    for (let i = 9; i < end; i++) {
        const byte = bytes[i];
        if (zeroRun >= 2 && byte === 3) {
            zeroRun = 0;
            continue;
        }
        zeroRun = byte === 0 ? zeroRun + 1 : 0;
        if (i >= 12) payload.push(byte);
    }
    let bit = 0;
    function readBit(): number {
        if (bit >= payload.length * 8) throw new RangeError('Truncated SPS');
        const index = bit++;
        return (payload[index >> 3] >> (7 - (index & 7))) & 1;
    }
    function unsignedGolomb(): number {
        let zeros = 0;
        while (!readBit()) {
            if (++zeros > 31) throw new RangeError('Invalid SPS code');
        }
        let value = 1;
        while (zeros-- > 0) value = value * 2 + readBit();
        return value - 1;
    }

    try {
        unsignedGolomb(); // seq_parameter_set_id
        if (unsignedGolomb() !== 1 || unsignedGolomb() !== 0 || unsignedGolomb() !== 0) return false;
        readBit(); // qpprime_y_zero_transform_bypass_flag
        if (readBit()) return false; // custom scaling matrix
        unsignedGolomb(); // log2_max_frame_num_minus4
        const orderType = unsignedGolomb();
        if (orderType === 0) unsignedGolomb();
        else if (orderType !== 2) return false;
        unsignedGolomb(); // max_num_ref_frames
        readBit(); // gaps_in_frame_num_value_allowed_flag
        unsignedGolomb(); // width
        unsignedGolomb(); // height
        if (!readBit()) return false; // interlaced
        readBit(); // direct_8x8_inference_flag
        if (readBit()) {
            for (let i = 0; i < 4; i++) unsignedGolomb(); // cropping offsets
        }
        if (readBit() !== 0 || readBit() !== 1) return false; // no VUI, then rbsp_stop_one_bit
        const remaining = payload.length * 8 - bit;
        if (remaining >= 8) return false; // unexpected trailing bytes
        for (let i = 0; i < remaining; i++) {
            if (readBit() !== 0) return false; // rbsp_alignment_zero_bit
        }
        return true;
    } catch {
        return false;
    }
}
