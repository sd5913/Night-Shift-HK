export function decodeRoadGeometry(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4) throw new Error("Truncated road geometry batch");
  const headerSize = new DataView(buffer).getUint32(0, true);
  const dataOffset = Math.ceil((headerSize + 4) / 4) * 4;
  if (dataOffset > bytes.length) throw new Error("Invalid road geometry header");
  const records = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerSize)));
  if (!Array.isArray(records)) throw new Error("Invalid road geometry records");
  const restore = value => {
    if (Array.isArray(value)) return value.map(restore);
    if (value && typeof value === "object") {
      if (Object.hasOwn(value, "$float32")) {
        const [offset, length] = value.$float32;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
            || offset < 0 || length < 0 || offset % 4 || dataOffset + offset + length * 4 > bytes.length)
          throw new Error("Invalid road geometry buffer");
        return new Float32Array(buffer, dataOffset + offset, length);
      }
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restore(item)]));
    }
    return value;
  };
  return records.map(restore);
}
