import { describe, expect, it } from 'vitest';
import { messageLink } from '../src/utils/discord.js';

describe('messageLink', () => {
  it('construye el enlace permanente a un mensaje del guild', () => {
    expect(messageLink('111111111111111111', '222222222222222222', '333333333333333333')).toBe(
      'https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333',
    );
  });

  it('usa el canal de anuncios por defecto en el enlace del hub de eventos', () => {
    expect(
      messageLink('guild', '1557904479213461615', 'msg').startsWith(
        'https://discord.com/channels/guild/1557904479213461615/',
      ),
    ).toBe(true);
  });
});