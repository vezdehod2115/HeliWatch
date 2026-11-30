import { Icon } from '../../app/icons';

interface BrowseOverlayProps {
  canConfirm: boolean;
  onBack: () => void;
  onYoutube: () => void;
  onConfirm: () => void;
}

/** Навигация остаётся на сайте; в комнату попадает только подтверждённое видео. */
export function BrowseOverlay({ canConfirm, onBack, onYoutube, onConfirm }: BrowseOverlayProps) {
  return (
    <div className="hw-browse-actions">
      <button
        type="button"
        className="hw-browse-fab hw-browse-confirm"
        data-hw-region="browse-confirm"
        onClick={onConfirm}
        disabled={!canConfirm}
      >
        <Icon name="video" size={16} />
        <span>Смотреть в комнате</span>
      </button>
      <div className="hw-browse-row">
        <button
          type="button"
          className="hw-browse-fab"
          data-hw-region="browse-cancel"
          onClick={onBack}
          aria-label="Отменить выбор и вернуться в комнату"
        >
          <Icon name="back" size={16} />
          <span>Отмена</span>
        </button>
        <button
          type="button"
          className="hw-browse-fab"
          data-hw-region="browse-youtube"
          onClick={onYoutube}
        >
          <Icon name="play" size={16} />
          <span>YouTube</span>
        </button>
      </div>
    </div>
  );
}
