const ALLOWED_TRACKS = new Set(["camera", "microphone", "screen", "screen-audio"]);

export class SalaSubscriber {
  constructor(signaling) {
    this.signaling = signaling;
  }

  validateRemoteTracks(tracks) {
    if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 64) {
      const error = new Error("Envía entre 1 y 64 publicaciones remotas por operación.");
      error.status = 400;
      error.code = "invalid_remote_tracks";
      throw error;
    }

    return tracks.map((track) => {
      if (track?.location !== "remote" || !ALLOWED_TRACKS.has(track.trackName) ||
          typeof track.sessionId !== "string" || !/^[A-Za-z0-9_-]{6,180}$/.test(track.sessionId)) {
        const error = new Error("La suscripción remota contiene una sesión o trackName inválidos.");
        error.status = 400;
        error.code = "invalid_remote_track";
        throw error;
      }
      return {
        location: "remote",
        sessionId: track.sessionId,
        trackName: track.trackName,
        ...(track.simulcast && typeof track.simulcast === "object" ? { simulcast: track.simulcast } : {})
      };
    });
  }

  async subscribe(sessionId, tracks) {
    const validated = this.validateRemoteTracks(tracks);
    return this.signaling.tracksNew(sessionId, { tracks: validated });
  }
}
