import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppUpdateCard } from './AppUpdateCard';

const { useUpdate, supported } = vi.hoisted(() => ({ useUpdate: vi.fn(), supported: vi.fn() }));
vi.mock('../../native/appUpdate', () => ({ canUseAppUpdates: supported }));
vi.mock('../../stores/appUpdate', () => ({ useAppUpdateStore: useUpdate }));

beforeEach(() => {
  supported.mockReturnValue(true);
  useUpdate.mockReturnValue({ result: null, busy: null, message: null, check: vi.fn(), install: vi.fn() });
});

it('на текущей версии предлагает только проверку', () => {
  useUpdate.mockReturnValue({ result: { status: 'current' }, busy: null, message: null });
  const html = renderToStaticMarkup(<AppUpdateCard />);
  expect(html).toContain('Текущая версия: ');
  expect(html).toContain('Установлена актуальная версия');
  expect(html).toContain('Проверить обновления');
  expect(html).not.toContain('Скачать и установить');
});

it('для нового релиза показывает версию и объясняет подтверждение Android', () => {
  useUpdate.mockReturnValue({ result: { status: 'available', version: '0.9.96', size: 17 * 1024 ** 2 }, busy: null, message: null });
  const html = renderToStaticMarkup(<AppUpdateCard />);
  expect(html).toContain('<strong>0.9.96</strong>');
  expect(html).toContain('17 МБ');
  expect(html).toContain('подтвердите установку в Android');
  expect(html).toContain('Скачать и установить');
});

it('не предлагает загрузку в отладочной сборке или за пределами Android', () => {
  supported.mockReturnValue(false);
  const html = renderToStaticMarkup(<AppUpdateCard />);
  expect(html).toContain('релизной Android-сборке');
  expect(html).not.toContain('<button');
});
