import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Avatar } from './Avatar';

describe('заглушка аватара', () => {
  it('показывает фиксированный круг с инициалами, пока локального фото нет', () => {
    const html = renderToStaticMarkup(<Avatar hash="uncached" name="  Маша Антонова  " size={28} />);
    expect(html).toContain('class="hw-avatar"');
    expect(html).toContain('width:28px;height:28px');
    expect(html).toContain('aria-hidden="true">МА</span>');
    expect(html).not.toContain('<img');
  });

  it('не разрезает emoji и имеет нейтральную заглушку для пустого имени', () => {
    expect(renderToStaticMarkup(<Avatar hash={null} name="🌙 Юлия" />)).toContain('🌙Ю</span>');
    expect(renderToStaticMarkup(<Avatar hash={null} name="   " />)).toContain('?</span>');
  });
});
