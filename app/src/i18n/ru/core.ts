import type en from '../en/core';
import type { Dict } from '../types';

export default {
  'common.cancel': 'Отмена',
  'common.close': 'Закрыть',
  'common.back': 'Назад',
  'common.save': 'Сохранить',
  'common.retry': 'Повторить',
  'common.delete': 'Удалить',
  'common.done': 'Готово',
  'common.change': 'Изменить',
  'common.loading': 'Загрузка…',
  'common.offline': 'Нет связи',
  'common.error': 'Ошибка',

  'settings.language': 'Язык',
  'settings.langSystem': 'Как на устройстве ({name})',

  'api.offline': 'Нет связи с компьютером',

  'format.externalImage': 'Внешнее изображение',
  'format.image': 'Изображение',
  'format.openImage': 'Открыть на весь экран: {alt}',
  'format.now': 'сейчас',
  'format.minutes': '{n} мин',
  'format.hours': '{n} ч',
  'format.yesterday': 'вчера',
  'format.seconds': '{s} с',
  'format.minSec': '{m} мин {s} с',
} satisfies Dict<typeof en>;
