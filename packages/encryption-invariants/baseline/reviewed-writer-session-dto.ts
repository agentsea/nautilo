import type { DtoDeclaration } from "../src/node/dto-inventory";

export const WRITER_LINK_LOCATOR = "app_bridge:app_to_host:nautilo.app.links.req#open";
export const TRUSTED_WRITER_SESSION_LOCATOR =
  "http:accepted_arbitrary:packages/types/src/api.ts#TrustedLiveMiniAppSessionContext";

const APP_BRIDGE_REQUEST =
  "app_bridge:host_to_app_arbitrary:apps/workbench/src/apps/app-bridge.ts#AppBridgeRequest";
const ROOM_MESSAGE_POST = "http:request_response:POST /api/rooms/:roomId/messages";
const ADMIN_PASSWORD_RESET = "http:request_response:POST /api/admin/users/:id/reset-password";

const WRITER_SELECTION_SHAPE =
  "{anchor:{blockId:string;offset:number};focus:{blockId:string;offset:number};tableCellRange?:{blockId:string;end:{colIndex:number;rowIndex:number};start:{colIndex:number;rowIndex:number}}}";

const NEW_DECLARATIONS: readonly DtoDeclaration[] = [
  {
    observationId: "wire.app.bridge.app.to.host.nautilo.app.links.req.open.1inowi7",
    locator: WRITER_LINK_LOCATOR,
    structuralSignatures: [
      'frame.payload:{op:"open";requestId:string;type:"nautilo.app.links.req";url:string}',
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.accepted.arbitrary.packages.types.src.api.ts.trustedliveminiappsessioncontext.1wqsi3i",
    locator: TRUSTED_WRITER_SESSION_LOCATOR,
    structuralSignatures: [
      "declaration.payload:{appId:string;instructions:string;writerSelection?:unresolved<Readonly>}",
    ],
    arbitraryPayloads: [{ path: "writerSelection", schema: "CapturedWriterSelection" }],
  },
];

function replaceOneSignature(
  entry: DtoDeclaration,
  before: string,
  after: string,
): readonly string[] {
  let replacements = 0;
  const signatures = (entry.structuralSignatures ?? []).map((signature) => {
    const fragments = signature.split(before);
    replacements += fragments.length - 1;
    return fragments.join(after);
  });
  if (replacements !== 1) {
    throw new Error(`Expected one reviewed DTO fragment for ${entry.locator}, found ${replacements}`);
  }
  return signatures;
}

export function reviewedWriterSessionDtoDeclarations(
  declarations: readonly DtoDeclaration[],
): readonly DtoDeclaration[] {
  return [
    ...declarations.map((entry): DtoDeclaration => {
      switch (entry.locator) {
        case APP_BRIDGE_REQUEST:
          return {
            ...entry,
            structuralSignatures: replaceOneSignature(
              entry,
              '}|{op:"openWorkspaceCopy";requestId:string;type:"nautilo.app.media.req"}',
              '}|{op:"open";requestId:string;type:"nautilo.app.links.req";url:string}|{op:"openWorkspaceCopy";requestId:string;type:"nautilo.app.media.req"}',
            ),
          };
        case ROOM_MESSAGE_POST:
          return {
            ...entry,
            structuralSignatures: replaceOneSignature(
              entry,
              'instructions:string;sessionId:string;sessionToken:string}',
              `instructions:string;sessionId:string;sessionToken:string;writerSelection?:${WRITER_SELECTION_SHAPE}}`,
            ),
          };
        case ADMIN_PASSWORD_RESET:
          return {
            ...entry,
            structuralSignatures: [...(entry.structuralSignatures ?? []), "response.body:{code:string}"],
          };
        default:
          return entry;
      }
    }),
    ...NEW_DECLARATIONS,
  ];
}
