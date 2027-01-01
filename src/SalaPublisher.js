const ALLOWED_TRACKS = new Set(["camera", "microphone", "screen", "screen-audio"]);

function validateOffer(value) {
  if (!value || value.type !== "offer" || typeof value.sdp !== "string" || value.sdp.length < 20 || value.sdp.length > 900000) {
    const error = new Error("Se requiere una oferta SDP válida.");
    error.status = 400;
    error.code = "invalid_sdp_offer";
    throw error;
  }
  return { type: "offer", sdp: value.sdp };
}

function successfulTracks(requested, response) {
  const returned = Array.isArray(response?.tracks) ? response.tracks : null;
  if (!returned) return requested;
  const byMid = new Map(returned.filter((item) => item?.mid != null).map((item) => [String(item.mid), item]));
  return requested.filter((track, index) => {
    const result = byMid.get(String(track.mid)) || returned[index];
    return !result || (!result.errorCode && !result.errorDescription);
  });
}

export class SalaPublisher {
  constructor(signaling) {
    this.signaling = signaling;
  }

  validateTracks(tracks) {
    if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 8) {
      const error = new Error("Envía entre 1 y 8 pistas locales por operación.");
      error.status = 400;
      error.code = "invalid_tracks";
      throw error;
    }

    return tracks.map((track) => {
      if (track?.location !== "local" || !ALLOWED_TRACKS.has(track.trackName) ||
          typeof track.mid !== "string" || !/^\d{1,4}$/.test(track.mid)) {
        const error = new Error("Cada pista local requiere location=local, mid válido y trackName permitido.");
        error.status = 400;
        error.code = "invalid_local_track";
        throw error;
      }
      return { location: "local", mid: track.mid, trackName: track.trackName };
    });
  }

  async publish(sessionId, body) {
    const tracks = this.validateTracks(body?.tracks);
    const sessionDescription = validateOffer(body?.sessionDescription);
    const response = await this.signaling.tracksNew(sessionId, { sessionDescription, tracks });
    return {
      response,
      successful: successfulTracks(tracks, response)
    };
  }
}
