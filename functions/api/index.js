import { handleRandomImageRequest } from '../random/index.js';

export async function onRequest(context) {
    return handleRandomImageRequest(context, { mode: 'public' });
}
