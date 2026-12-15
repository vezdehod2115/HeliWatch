import { useEffect, type CSSProperties } from 'react';
import type { FloatingReaction } from '../../stores/chat';
import { REACTION_FLOAT_MS } from './emoji';

interface FloatingReactionsProps {
  reactions: FloatingReaction[];
  onDone: (key: string) => void;
}

function FloatingReactionItem({
  reaction,
  onDone,
}: {
  reaction: FloatingReaction;
  onDone: (key: string) => void;
}) {
  useEffect(() => {
    const remaining = Math.max(0, reaction.at + REACTION_FLOAT_MS - Date.now());
    const timer = window.setTimeout(() => onDone(reaction.key), remaining);
    return () => window.clearTimeout(timer);
  }, [reaction.at, reaction.key, onDone]);

  return (
    <span
      className={`hw-floating${reaction.self ? ' is-self' : ''}`}
      style={{
        left: `${reaction.x * 100}%`,
        top: `${reaction.y * 100}%`,
        '--hw-reaction-drift': `${(reaction.x - 0.5) * 160}px`,
      } as CSSProperties}
      aria-hidden="true"
    >
      <span className="hw-floating-emoji">{reaction.emoji}</span>
      <span className="hw-floating-name" style={{ color: reaction.self ? undefined : '#9dbfb7' }}>
        {reaction.name}
      </span>
    </span>
  );
}

/** Всплывающие реакции поверх видео: тап по эмодзи виден всем в комнате. */
export function FloatingReactions({ reactions, onDone }: FloatingReactionsProps) {
  useEffect(() => {
    const expire = () => {
      for (const reaction of reactions) {
        if (document.hidden || Date.now() - reaction.at >= REACTION_FLOAT_MS) onDone(reaction.key);
      }
    };
    document.addEventListener('visibilitychange', expire);
    expire();
    return () => document.removeEventListener('visibilitychange', expire);
  }, [reactions, onDone]);
  const now = Date.now();
  const visible = reactions.filter((reaction) => reaction.at + REACTION_FLOAT_MS > now);
  if (visible.length === 0) {
    return null;
  }
  return (
    // Без data-hw-region: слой декоративный, иначе он на 2.6 с перекрывал бы
    // тапы по сайту под видео.
    <div className="hw-floating-layer">
      {visible.map((reaction) => (
        <FloatingReactionItem key={reaction.key} reaction={reaction} onDone={onDone} />
      ))}
    </div>
  );
}
