import type { SitePlayer } from '../../net/protocol';
import type { RoomStore } from '../../stores/room';

export function roomSnapshot(state: RoomStore) {
  return {
    phase: state.phase,
    mode: state.mode,
    strategy: state.strategy,
    hostUserId: state.hostUserId,
    members: state.members,
    error: state.error,
    hint: state.hint,
    peerCount: state.peerCount,
    driverId: state.driverId,
    title: state.title,
    limit: state.limit,
    closed: state.closed,
    knock: state.knock,
    joinRequests: state.joinRequests,
    sourceUrl: state.playback?.src.url,
    sourcePlayer: state.playback?.src.player,
    sourceQuality: state.playback?.src.quality,
    sourceFileName: state.playback?.src.fileName,
    sourceDuration: state.playback?.src.duration,
    sourcePlaying: state.mode === 'stream' && state.playback?.playing === true,
    sourceRate: state.mode === 'stream' ? state.playback?.rate : undefined,
  };
}

export function sameSitePlayer(a?: SitePlayer, b?: SitePlayer): boolean {
  return a === b || (!!a && !!b && a.length === b.length &&
    a.every((frame, index) => frame.url === b[index]?.url && frame.index === b[index]?.index));
}
