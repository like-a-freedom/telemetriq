// Safari can copy the full-range canvas tag to AVC metadata even when the
// encoded High Profile SPS omits VUI (H.264 defaults to limited range).
// Recognize only the single-SPS, progressive 4:2:0 configuration we export.
// Leave explicit color signaling and unfamiliar bitstreams alone.
export function hasImplicitAvcRange(description: AllowSharedBufferSource | undefined): boolean {
    if (!description) return false;
    const bytes = ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
        : new Uint8Array(description);
    if (bytes[0] !== 1 || (bytes[5] & 31) !== 1 || (bytes[8] & 31) !== 7 || bytes[9] !== 100) return false;
    const end = 8 + bytes[6] * 256 + bytes[7];
    if (end > bytes.length || end <= 12) return false;
    // Remove emulation prevention bytes before reading the SPS payload.
    const payload: number[] = [];
    for (let i = 12; i < end; i++) {
        if (bytes[i] === 3 && bytes[i - 1] === 0 && bytes[i - 2] === 0) continue;
        payload.push(bytes[i]);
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
        return readBit() === 0 && readBit() === 1; // no VUI, then rbsp_stop_one_bit
    } catch {
        return false;
    }
}
