import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { AppError, invalid } from "../errors.js";
import type { PrepareFile } from "./contracts.js";
import { readTcx, validateGpx } from "./files-xml.js";
import { validateFit } from "./fit.js";
import { encodeIndoorActivity } from "./fit-activity.js";

const decompress = promisify(gunzip);
const tooLarge = () => new AppError(413, "file_too_large", "Activity file exceeds the upload limit");

async function unpack(bytes: Buffer, maxBytes: number): Promise<Buffer> {
  try {
    return await decompress(bytes, { maxOutputLength: maxBytes, rejectGarbageAfterEnd: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
    throw invalid("Invalid or incomplete gzip activity file");
  }
}

export const prepareFile: PrepareFile = async (filename, bytes, activity, maxBytes) => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || bytes.length > maxBytes) throw tooLarge();
  const match = /^(?!\.)([^\p{Cc}"/\\:]+)\.(fit|tcx|gpx)(\.gz(?:ip)?)?$/iu.exec(filename);
  if (!match || Buffer.byteLength(filename) > 255) {
    throw invalid("Expected a FIT, TCX or GPX filename, optionally gzip compressed");
  }
  const [, stem, extension, compressed] = match;
  const type = extension.toLowerCase();
  const data = compressed ? await unpack(bytes, maxBytes) : bytes;
  if (!data.length) throw invalid("Empty activity file");

  if (type === "fit") validateFit(data);
  else if (type === "gpx") validateGpx(data);
  else {
    const tcx = readTcx(data);
    const hasPosition = tcx.Lap.some((lap) =>
      lap.Track.some((track) => track.Trackpoint.some((point) => point.Position)),
    );
    if (!hasPosition) {
      const converted = encodeIndoorActivity(tcx, activity);
      if (converted.length > maxBytes) throw tooLarge();
      return { filename: `${stem}.fit`, bytes: converted, format: "converted" };
    }
  }
  return { filename: `${stem}.${type}`, bytes: data, format: "original" };
};
