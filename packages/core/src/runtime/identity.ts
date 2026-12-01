import { sha256 } from '../hash.ts';

export const runtimeDeliveryId = (executionId: string): string => 'delivery_' + sha256(executionId).slice(0, 32);
/** Provider call IDs may repeat across rounds or contain characters outside the platform ID alphabet. */
export const runtimeInputId = (step: number, callId: string): string => 'input_' + sha256(`${step}:${callId}`);
