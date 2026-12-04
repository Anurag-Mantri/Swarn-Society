// Playwright's voice room double. Tests observe disconnects through DOM events.
export const RoomEvent = {
  ParticipantConnected: 'joined', ParticipantDisconnected: 'left', TrackSubscribed: 'track',
  TrackUnsubscribed: 'untrack', AudioPlaybackStatusChanged: 'audio', Reconnecting: 'retrying',
  Reconnected: 'reconnected', Disconnected: 'disconnected',
};
export const Track = { Kind: { Audio: 'audio' } };
export class Room {
  localParticipant = {
    identity: 'local', name: 'Browser participant',
    setMicrophoneEnabled: async () => { throw new Error('Microphone denied'); },
  };
  remoteParticipants = new Map();
  canPlaybackAudio = true;
  on() { return this; }
  async connect() {}
  async disconnect() { window.dispatchEvent(new Event('mock-room-disconnected')); }
}
