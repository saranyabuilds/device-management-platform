import { parseEvents } from './live-stream.service';

describe('parseEvents', () => {
  it('splits complete events and keeps the incomplete rest', () => {
    const { events, rest } = parseEvents(
      'data: {"a":1}\n\nevent: ping\ndata: \n\n: comment\n\nevent: unavailable\r\ndata:\r\n\r\ndata: {"b"',
    );

    expect(events).toEqual([
      { type: undefined, data: '{"a":1}' },
      { type: 'ping', data: '' },
      { type: 'unavailable', data: '' },
    ]);
    expect(rest).toBe('data: {"b"');
  });

  it('joins multi-line data and reads an event split across chunks', () => {
    const first = parseEvents('id: 1\ndata: line one\n');
    expect(first.events).toEqual([]);

    const second = parseEvents(`${first.rest}data: line two\n\n`);
    expect(second.events).toEqual([{ type: undefined, data: 'line one\nline two' }]);
    expect(second.rest).toBe('');
  });
});
