import { deviceTools, type DeviceInfo, type DeviceTool } from '@ruimte/contracts';

/*
 * Whether a person can press, touch and type on a device from here. That goes through the session its picture opens, so a
 * device without one, such as one inside an environment, takes input from agents alone, whatever it announces.
 */
export function takesPersonInput({ capabilities }: Pick<DeviceInfo, 'capabilities'>): boolean {
    return capabilities.stream && capabilities.input;
}

/* The tools a person gets for a device: what it announces, without the clipboard when no session of theirs reaches it. */
export function personTools(device: Pick<DeviceInfo, 'capabilities'>): DeviceTool[] {
    return deviceTools(device).filter((tool) => tool !== 'clipboard' || device.capabilities.stream);
}
