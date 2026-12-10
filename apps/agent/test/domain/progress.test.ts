/**
 * Delivery metadata helpers: delivery identity travels as Slack message
 * metadata and never appears in the text.
 */
import { describe, expect, it } from 'vitest';
import {
  deliveryMetadata,
  DELIVERY_METADATA_EVENT_TYPE,
  parseDeliveryMetadata,
} from '../../src/domain/delivery/metadata.js';

describe('delivery metadata', () => {
  it('carries delivery identity as Slack metadata', () => {
    const metadata = deliveryMetadata({ operationId: 'out-3-ab12cd', revision: 4, answer: true });
    expect(metadata).toEqual({
      event_type: DELIVERY_METADATA_EVENT_TYPE,
      event_payload: { operation_id: 'out-3-ab12cd', revision: 4, answer: true },
    });
    expect(parseDeliveryMetadata(metadata)).toEqual({
      operationId: 'out-3-ab12cd',
      revision: 4,
      answer: true,
    });
  });

  it('rejects foreign or malformed message metadata', () => {
    expect(parseDeliveryMetadata(undefined)).toBeNull();
    expect(
      parseDeliveryMetadata({ event_type: 'other_app', event_payload: { operation_id: 'x' } }),
    ).toBeNull();
    expect(
      parseDeliveryMetadata({
        event_type: DELIVERY_METADATA_EVENT_TYPE,
        event_payload: { operation_id: '', revision: 1 },
      }),
    ).toBeNull();
    expect(
      parseDeliveryMetadata({
        event_type: DELIVERY_METADATA_EVENT_TYPE,
        event_payload: { operation_id: 'out-1-a', revision: -1 },
      }),
    ).toBeNull();
    // A missing answer flag is not an answer.
    expect(
      parseDeliveryMetadata({
        event_type: DELIVERY_METADATA_EVENT_TYPE,
        event_payload: { operation_id: 'out-1-a', revision: 2 },
      }),
    ).toEqual({ operationId: 'out-1-a', revision: 2, answer: false });
  });
});
