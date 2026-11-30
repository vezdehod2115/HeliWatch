import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { Icon } from '../../app/icons';
import { cancelPipRecovery, handlePipPause, holdsPipPause } from '../../native/pipPlayback';
import { viewerWaitingText } from './streamCopy';

export interface RemoteStreamPlayerHandle {
  setVolume: (volume: number) => void;
  stop: () => void;
}

interface RemoteStreamPlayerProps {
  stream: MediaStream | null;
  fileName?: string;
  started: boolean;
  stopped: boolean;
  error?: string | null;
  hostName?: string;
  onNotice: (text: string) => void;
  onVideoState?: (state: { playing: boolean; width: number; height: number }) => void;
}

/** Гость получает поток, но не управляет источником у хоста. */
export const RemoteStreamPlayer = forwardRef<RemoteStreamPlayerHandle, RemoteStreamPlayerProps>(
  function RemoteStreamPlayer(
    { stream, fileName, started, stopped, error, hostName, onNotice, onVideoState },
    ref,
  ) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const noticeRef = useRef(onNotice);
    noticeRef.current = onNotice;
    const [needsGesture, setNeedsGesture] = useState(false);
    const desiredVolume = useRef(1);

    const report = (): void => {
      const video = videoRef.current;
      onVideoState?.({
        playing: Boolean(video && !video.ended && (!video.paused || holdsPipPause(video))),
        width: video?.videoWidth ?? 0,
        height: video?.videoHeight ?? 0,
      });
    };

    const playStream = useCallback((video: HTMLVideoElement, source: MediaStream): void => {
      video.muted = false;
      video.volume = desiredVolume.current;
      void video.play().then(() => {
        if (video.srcObject === source) setNeedsGesture(false);
      }).catch((failure: unknown) => {
        if (video.srcObject !== source) return;
        const name = failure instanceof DOMException ? failure.name : '';
        if (name === 'AbortError') return;
        setNeedsGesture(true);
        if (name !== 'NotAllowedError') noticeRef.current('Не удалось запустить поток хоста');
      });
    }, []);

    useImperativeHandle(ref, () => ({
      setVolume: (volume) => {
        desiredVolume.current = Math.min(1, Math.max(0, volume));
        if (videoRef.current) videoRef.current.volume = desiredVolume.current;
      },
      stop: () => {
        const video = videoRef.current;
        if (!video) return;
        cancelPipRecovery(video);
        video.pause();
        video.srcObject = null;
      },
    }), []);

    useEffect(() => {
      const video = videoRef.current;
      if (!video) return;
      setNeedsGesture(false);
      video.srcObject = stream;
      if (stream) playStream(video, stream);
      return () => {
        if (video.srcObject !== stream) return;
        cancelPipRecovery(video);
        video.pause();
        video.srcObject = null;
      };
    }, [stream, playStream]);

    const waiting = viewerWaitingText({ hasStream: stream !== null, started, stopped, error });
    const showOverlay = !stream || needsGesture;

    return (
      <div className="hw-streamplayer" data-hw-region="player">
        <video
          ref={videoRef}
          className="hw-video"
          playsInline
          onClick={() => {
            const video = videoRef.current;
            if (stream && video?.paused) playStream(video, stream);
          }}
          onPlaying={report}
          onPause={(event) => handlePipPause(event.currentTarget, report)}
          onLoadedMetadata={report}
          onResize={report}
          onError={() => onNotice('Поток от хоста не открылся: попросите перезапустить раздачу')}
        />
        {showOverlay && (
          <div className="hw-streamplayer-wait">
            {stream ? (
              <>
                <div className="hw-player-empty-mark"><Icon name="play" size={36} /></div>
                <strong>Включите звук и видео</strong>
                <button
                  type="button"
                  className="hw-primary"
                  onClick={() => {
                    if (videoRef.current) playStream(videoRef.current, stream);
                  }}
                >
                  Включить
                </button>
              </>
            ) : (
              <>
                <span className={`hw-spinner${stopped || error ? ' is-idle' : ''}`} aria-hidden="true" />
                <strong>{fileName ?? 'Файл хоста'}</strong>
                <p>{waiting}</p>
                {hostName ? <span className="hw-streamplayer-host">Раздаёт {hostName}</span> : null}
              </>
            )}
          </div>
        )}
        {stream && !showOverlay && (
          <div className="hw-streamplayer-bar">
            <span className="hw-dot is-live" />
            <Icon name="video" size={14} />
            <span className="hw-streamplayer-name">{fileName ?? 'Файл хоста'}</span>
            <span className="hw-streamplayer-view">только просмотр</span>
          </div>
        )}
      </div>
    );
  },
);
