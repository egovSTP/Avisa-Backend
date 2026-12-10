/**
 * zod with the .openapi() extension, so the schemas that validate requests also
 * describe them in the OpenAPI document. Import z from here in HTTP schemas.
 */
import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);

export { z };
