import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as nautiloSchema from "@nautilo/db/schema";
import {
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { inventoryDrizzleSchema } from "../../src/node/schema-inventory";
import { MIGRATION_TREE_BASELINE } from "../../baseline/inventory-fingerprints";
import {
  compareSchemaAndMigrationInventory,
  inventoryMigrationTree,
} from "../../src/node/migration-inventory";

const temporaryDirectories: string[] = [];

const TABLES_ADDED_SINCE_THE_PRIOR_MIGRATION_ASSERTION = [
  "public.chatgpt_registrations",
  "public.conversion_operations",
  "public.external_operator_control_archive",
  "public.external_operator_sessions",
  "public.foreground_memory_crypto_publication_receipts",
  "public.group_moderation_scopes",
  "public.message_deletion_receipts",
  "public.reflection_authority_cutoffs",
  "public.reflection_record_cold_proof_cells",
  "public.reflection_record_fresh_assessments",
  "public.reflection_summary_recoveries",
  "public.memory_recovery_deferred_items",
  "public.memory_review_effect_deliveries",
  "public.memory_recovery_runs",
  "public.memory_review_model_recoveries",
  "public.memory_review_owner_retirements",
  "public.room_journal_event_isolations",
  "public.room_journal_revisions",
  "public.room_journal_verified_payloads",
  "public.room_journal_owner_retirements",
  "public.moderation_actions",
  "public.moderation_restrictions",
  "public.moderation_subjects",
  "public.personal_capability_preferences",
  "public.personal_provider_credentials",
  "public.protected_task_continuation_receipts",
  "public.protected_task_execution_segment_receipts",
  "public.protected_task_run_output_bindings",
  "public.protected_task_wake_continuation_receipts",
  "public.room_journal_model_recoveries",
  "public.server_admission",
  "public.server_moderation_policy",
  "public.server_provider_policy",
  "public.server_public_join",
  "public.soul_generation_attempts",
  "public.task_cancellation_crypto_staging_receipts",
  "public.task_content_backfill_failures",
  "public.task_content_backfill_scans",
  "public.task_definition_crypto_revisions",
  "public.task_historical_content_crypto_staging_receipts",
  "public.task_run_message_associations",
  "public.task_run_result_crypto_revisions",
  "public.task_terminal_message_crypto_staging_receipts",
] as const;

/** Immutable Task migration bytes, including the merge-renumbered protected
 * Task foundation and the appended signer and fallback migrations. */
const IMMUTABLE_TASK_MIGRATION_MANIFEST = [
  {
    path: "0362_gifted_human_fly.sql",
    sha256: "47d57497f2e98968dc30a9f25124c9ed9ec4e855e346c3d257cfa0d363f6f3a5",
  },
  {
    path: "0363_funny_korg.sql",
    sha256: "916d0fe2e5e1efcf9285fbd44e3c3286229c8007d2122f510fd7cf082ef3980b",
  },
  {
    path: "0364_mean_mindworm.sql",
    sha256: "36b24fdf1fb15ef7e7d2227f740dda24d530e229082a5e5581b6147499c7f3b8",
  },
  {
    path: "0365_fearless_stingray.sql",
    sha256: "f951ee929c4ef38ccd8ae975f54a4fd4c0aa5708fdb0c903057a61864845c822",
  },
  {
    path: "0366_exotic_starjammers.sql",
    sha256: "547baab01a27d6719a0d72fa54f023d7f9610e3e72934223085d3313748da35d",
  },
  {
    path: "0367_famous_slayback.sql",
    sha256: "8fbb1f69bf347c910018a90e1bb1914fb0ac2a1a57f0b0aa2857aa5da12fe636",
  },
  {
    path: "0368_thin_nico_minoru.sql",
    sha256: "572128250325efe66c209eb325cf5a7f1f61b754cb1c4d6d0f3914547b1a4f0a",
  },
  {
    path: "0369_illegal_ken_ellis.sql",
    sha256: "ef846cd58ffb43cfc01b5dab629e75b9dd5ec7b0618f31e38a6bb18b36f0e285",
  },
  {
    path: "0370_hard_franklin_storm.sql",
    sha256: "269451f9b609db46c67c071f28844dc2248fe7db694d215fe9dfa52474987f1f",
  },
  {
    path: "0371_tranquil_justin_hammer.sql",
    sha256: "ed18d20940f82db055d0a60f8623c2fd3691c76df4b5ca1818627324d654491b",
  },
  {
    path: "0372_unknown_mattie_franklin.sql",
    sha256: "6fe81689f591d4e8c367b8bd1b7db385b088788876410862ba1433da992cea83",
  },
  {
    path: "0373_lame_la_nuit.sql",
    sha256: "99c21f1b41e912baf71e3db8d2ed7e45a15ffef01aa3d95c20526a4f498e62ca",
  },
  {
    path: "0374_abandoned_thundra.sql",
    sha256: "e70023c5dcf4012c74d271e56b22b6f8b8dc25099df36215953aad4a775e3767",
  },
  {
    path: "0375_strange_red_shift.sql",
    sha256: "950d05509ccf6affa335753842e8f2f07a47ee5c1877577fadb8df48626b3f2b",
  },
  {
    path: "0376_youthful_darkstar.sql",
    sha256: "d8f0f95bbe7fa50fe0ae419fa943dae85aa56c94487631a594876f26a1b8c673",
  },
  {
    path: "0377_brief_snowbird.sql",
    sha256: "18d2b76404902c0e42215f9f8c92c7599cc79489133360e7ba5488afcc3a7fd6",
  },
  {
    path: "0378_remarkable_shriek.sql",
    sha256: "6160a08eafa1d24bcf77f9d52b8e3aba6da684a22c59c52302da8c1fce6e47e1",
  },
  {
    path: "0379_daily_junta.sql",
    sha256: "4f4304ee2091b5bb5a29fa23d094073109a17650d19b1d326bd89190705ed58d",
  },
  {
    path: "0380_loud_beast.sql",
    sha256: "5287a3fcc6e4c48cab14cd4a1c69951360469dfe1132ff2f756e2fe4aa3b7234",
  },
] as const;

/** Immutable external-operator transport, control, and audit migration bytes. */
const IMMUTABLE_EXTERNAL_OPERATOR_MIGRATION_MANIFEST = [
  {
    path: "0381_married_barracuda.sql",
    sha256: "27798cc120a87ca8b6d289bf5a4acba384bde84bd5c9fe7f2def5144dc0bc557",
  },
  {
    path: "0382_zippy_jean_grey.sql",
    sha256: "f6ab1fccafbd911fe930a3e846211d1276794251c98562cecb01ade25a7a4a27",
  },
  {
    path: "0383_natural_zarda.sql",
    sha256: "4e6d17ed9ae483fe29573e60e6ccbca242943c37a65617787c9562c13f58ec97",
  },
  {
    path: "0384_heavy_saracen.sql",
    sha256: "d40b99d3e610084fe55b8f7b0cbfc2bdab20b82844cf04fa1f074626280cd82f",
  },
  {
    path: "0385_operator_control_archive_cascade.sql",
    sha256: "80ff376b15d59816d08f95ef96733ab27e9f59abf8aed12daf80febbf755d091",
  },
] as const;

const IMMUTABLE_MEMORY_RECOVERY_MIGRATION_MANIFEST = [
  {
    path: "0387_eminent_absorbing_man.sql",
    sha256: "44d2c0041ce99a34e63733f9baba894d976b8f58ccff371e6eef56a2dcf55a72",
  },
  {
    path: "0388_acoustic_lester.sql",
    sha256: "25e107928a7960016bf5d97f25f311d10dff8e58b948a5ca50942fd5163a82ef",
  },
  {
    path: "0389_memory_review_model_recovery_privileges.sql",
    sha256: "2adf4e7c773b177daf414a6a44d92788c4b43207918578620dd776394ffde1f4",
  },
] as const;

const IMMUTABLE_WAKE_FK_PERMISSION_MIGRATION = {
  path: "0390_protected_task_wake_continuation_fk_permissions.sql",
  sha256: "7d4b232cc874788a3d5932e2026b09df91c7819fcc74cdc1770ca4f4972f0ce0",
} as const;

function temporaryMigrationTree(name: string): string {
  const directory = mkdtempSync(resolve(tmpdir(), `m220 ${name} `));
  temporaryDirectories.push(directory);
  mkdirSync(resolve(directory, "meta"), { recursive: true });
  return directory;
}

function writeJournal(
  directory: string,
  entries: readonly { idx: number; tag: string; when?: number }[],
): void {
  writeFileSync(
    resolve(directory, "meta/_journal.json"),
    `${JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: entries.map((entry) => ({
        version: "7",
        breakpoints: true,
        when: entry.when ?? 1,
        ...entry,
      })),
    }, null, 2)}\n`,
  );
}

function writeSnapshot(
  directory: string,
  index: number,
  tables: Record<string, readonly {
    name: string;
    type: string;
    notNull?: boolean;
    generated?: unknown;
    default?: unknown;
    primaryKey?: boolean;
  }[]>,
  tableSemantics: Readonly<Record<string, {
    compositePrimaryKeys?: Readonly<Record<string, {
      name: string;
      columns: readonly string[];
    }>>;
    uniqueConstraints?: Readonly<Record<string, {
      name: string;
      columns: readonly string[];
      nullsNotDistinct?: boolean;
    }>>;
    indexes?: Readonly<Record<string, {
      name: string;
      columns: readonly {
        expression: string;
        isExpression: boolean;
        asc: boolean;
        nulls: string;
      }[];
      isUnique: boolean;
      where?: string;
      concurrently?: boolean;
      method?: string;
      with?: Readonly<Record<string, string>>;
    }>>;
    foreignKeys?: Readonly<Record<string, {
      name: string;
      tableFrom: string;
      tableTo: string;
      columnsFrom: readonly string[];
      columnsTo: readonly string[];
      onDelete?: string;
      onUpdate?: string;
    }>>;
  }>> = {},
): void {
  writeFileSync(
    resolve(directory, `meta/${String(index).padStart(4, "0")}_snapshot.json`),
    `${JSON.stringify({
      id: `snapshot-${index}`,
      prevId: index === 0 ? "00000000-0000-0000-0000-000000000000" : "snapshot-0",
      version: "7",
      dialect: "postgresql",
      tables: Object.fromEntries(
        Object.entries(tables).map(([table, columns]) => [
          table,
          {
            name: table.split(".").at(-1),
            schema: table.split(".")[0],
            columns: Object.fromEntries(columns.map((column) => [
              column.name,
              {
                name: column.name,
                type: column.type,
                primaryKey: column.primaryKey ?? false,
                notNull: column.notNull ?? false,
                ...(column.default === undefined
                  ? {}
                  : { default: column.default }),
                ...(column.generated === undefined
                  ? {}
                  : { generated: column.generated }),
              },
            ])),
            compositePrimaryKeys:
              tableSemantics[table]?.compositePrimaryKeys ?? {},
            uniqueConstraints:
              tableSemantics[table]?.uniqueConstraints ?? {},
            indexes: tableSemantics[table]?.indexes ?? {},
            foreignKeys: tableSemantics[table]?.foreignKeys ?? {},
          },
        ]),
      ),
    }, null, 2)}\n`,
  );
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("migration inventory", () => {
  test("enumerates the actual journal, SQL bijection, and current snapshot without a DB", () => {
    const directory = resolve(import.meta.dir, "../../../db/src/migrations");
    const inventory = inventoryMigrationTree(directory);

    expect(inventory.migrations).toHaveLength(MIGRATION_TREE_BASELINE.migrations);
    expect(inventory.snapshots).toHaveLength(MIGRATION_TREE_BASELINE.snapshots);
    expect(inventory.missingSnapshotIndices).toHaveLength(29);
    expect(inventory.missingSnapshotIndices).toContain(6);
    expect(inventory.missingSnapshotIndices).toContain(118);
    expect(inventory.latestSnapshotIndex).toBe(MIGRATION_TREE_BASELINE.tip);
    expect(inventory.currentTables).toHaveLength(255);
    const currentTableLocators = new Set(
      inventory.currentTables.map((table) => table.locator),
    );
    expect(TABLES_ADDED_SINCE_THE_PRIOR_MIGRATION_ASSERTION).toHaveLength(43);
    for (const locator of TABLES_ADDED_SINCE_THE_PRIOR_MIGRATION_ASSERTION) {
      expect(currentTableLocators).toContain(locator);
    }
    expect(inventory.currentTables).toContainEqual({
      id: "db.public.session_messages",
      surface: "db",
      locator: "public.session_messages",
      schema: "public",
      name: "session_messages",
    });
    expect(inventory.currentColumns).toHaveLength(3456);
    expect(inventory.currentConstraints).toHaveLength(967);
    expect(inventory.currentConstraints).toContainEqual({
      locator: "public.actors#foreign_key:actors_owner_id_users_id_fk",
      tableLocator: "public.actors",
      kind: "foreign_key",
      name: "actors_owner_id_users_id_fk",
      columns: ["owner_id"],
      referencedTable: "public.users",
      referencedColumns: ["id"],
      onDelete: "cascade",
      onUpdate: "no action",
    });
    expect(inventory.historicalCreatedTables).toHaveLength(271);
    expect(inventory.historicalDroppedTables).toEqual([
      "public.collaboration_sessions",
      "public.grant_domain_envelope_acknowledgements",
      "public.grant_domain_heads",
      "public.grant_domain_publication_operations",
      "public.grant_domain_recipient_authorization_operations",
      "public.grant_domain_recipient_envelopes",
      "public.grant_domain_recipient_sync_campaigns",
      "public.namespace_grant_domain_bindings",
      "public.namespace_grant_domain_heads",
      "public.namespace_key_envelope_acknowledgements",
      "public.namespace_key_generation_heads",
      "public.namespace_key_publication_operations",
      "public.namespace_key_recipient_authorization_operations",
      "public.namespace_key_recipient_envelopes",
      "public.namespace_key_recipient_sync_campaigns",
      "public.remote_controller_request_nonces",
      "public.remote_host_selections",
      "public.remote_run_bindings",
      "public.remote_run_commands",
      "public.remote_run_jobs",
      "public.user_agent_preferences",
    ]);
    expect(inventory.currentColumns.filter((column) =>
      [
        "public.room_journal_state.rebuild_generation",
        "public.room_journal_state.rebuild_requested_at",
        "public.room_journal_state.rebuild_target_message_id",
        "public.session_messages.edit_revision",
        "public.session_messages.edited_at",
      ].includes(column.locator)
    ).map((column) => column.locator)).toEqual([
      "public.room_journal_state.rebuild_generation",
      "public.room_journal_state.rebuild_requested_at",
      "public.room_journal_state.rebuild_target_message_id",
      "public.session_messages.edit_revision",
      "public.session_messages.edited_at",
    ]);
    expect(inventory.currentColumns.find((column) =>
      column.locator === "public.memories.crypto_object_id"
    )).toMatchObject({
      locator: "public.memories.crypto_object_id",
      sqlType: "text",
      notNull: false,
    });
    expect(inventory.currentColumns.find((column) =>
      column.locator === "public.memory_crypto_revisions.memory_id"
    )).toMatchObject({
      locator: "public.memory_crypto_revisions.memory_id",
      sqlType: "uuid",
      notNull: true,
    });
    expect(inventory.currentColumns.find((column) =>
      column.locator === "public.memory_crypto_operations.operation_id"
    )).toMatchObject({
      locator: "public.memory_crypto_operations.operation_id",
      sqlType: "text",
      notNull: true,
    });
    // These immutable historical bytes remain pinned as new migrations append.
    // The reviewed full-tree fingerprint covers the later tail separately.
    expect(inventory.migrations.slice(264, 284)).toEqual([
      {
        "index": 264,
        "tag": "0264_complete_skreet",
        "path": "0264_complete_skreet.sql",
        "sha256": "f1569a6f7d02b247df20d75f0fd51688f1c8d2f0585023fddc89d4b6b04cb3b2"
      },
      {
        "index": 265,
        "tag": "0265_sweet_tarantula",
        "path": "0265_sweet_tarantula.sql",
        "sha256": "62b42e98c6fff940f67776b116f01d174cd148991105565c75a88266efdd1510"
      },
      {
        "index": 266,
        "tag": "0266_naive_wallflower",
        "path": "0266_naive_wallflower.sql",
        "sha256": "b3dfe2a6e9ade53f49e131759db2f199638304d5eb2f34928f22c5677855aac6"
      },
      {
        "index": 267,
        "tag": "0267_polite_paladin",
        "path": "0267_polite_paladin.sql",
        "sha256": "56eecbe4e160f8dd0bd87dda4268a5500e0df7f33c636d06241b91bdcdc1489a"
      },
      {
        "index": 268,
        "tag": "0268_gifted_strong_guy",
        "path": "0268_gifted_strong_guy.sql",
        "sha256": "fee58b58d765bdf4023dc860862f6fb90bf17f6af025aa3f2a77f655bbc4da71"
      },
      {
        "index": 269,
        "tag": "0269_aberrant_changeling",
        "path": "0269_aberrant_changeling.sql",
        "sha256": "4153962600f60d2eee75cec123917d0d0977515cbdb515dff50f673a106694cb"
      },
      {
        "index": 270,
        "tag": "0270_repair_memory_agent_semantic_grant",
        "path": "0270_repair_memory_agent_semantic_grant.sql",
        "sha256": "3a3e77ca00aa0785808a5818d8a1f39099209f1f16cd523339d8f66f17e63c8a"
      },
      {
        "index": 271,
        "tag": "0271_m314_public_room_message_authority",
        "path": "0271_m314_public_room_message_authority.sql",
        "sha256": "581894ce696a99e60880098db8bc15aaed33cd100de55769093bd0c8936fe992"
      },
      {
        "index": 272,
        "tag": "0272_m314_participant_set_authority",
        "path": "0272_m314_participant_set_authority.sql",
        "sha256": "498d83afbdcecf5634b24b75d176a4fe971deef4a4e09b2fe4ab5397ffa7d81b"
      },
      {
        "index": 273,
        "tag": "0273_breezy_marvel_apes",
        "path": "0273_breezy_marvel_apes.sql",
        "sha256": "497b6024a1279b5d1b0c522f964a0816545ca0bd0d1917c69ed98a9f700804e9"
      },
      {
        "index": 274,
        "tag": "0274_kind_wind_dancer",
        "path": "0274_kind_wind_dancer.sql",
        "sha256": "5e6f9ca998d39b061a06853ac23701468ecbd0e2ad968d592b04ef96b8af8d26"
      },
      {
        "index": 275,
        "tag": "0275_open_titanium_man",
        "path": "0275_open_titanium_man.sql",
        "sha256": "52fe560f01b3381901e573c86875205f6763a81bdaa36d57602e863a627b1d0c"
      },
      {
        "index": 276,
        "tag": "0276_tearful_dragon_lord",
        "path": "0276_tearful_dragon_lord.sql",
        "sha256": "5b5f26b9f68d0524bdcd82e4b4c2b06c661e556d8377511cb2c0fb881043d190"
      },
      {
        "index": 277,
        "tag": "0277_brainy_sentinels",
        "path": "0277_brainy_sentinels.sql",
        "sha256": "62a34533abf10586dd35eed824c0e99dc6ef547e8d87707ca2c635fda18e58a7"
      },
      {
        "index": 278,
        "tag": "0278_aspiring_sugar_man",
        "path": "0278_aspiring_sugar_man.sql",
        "sha256": "b18aed043c43fe28618eae2ead621a24d041ee364869ce88f3ff8e796f16fed2"
      },
      {
        "index": 279,
        "tag": "0279_early_killraven",
        "path": "0279_early_killraven.sql",
        "sha256": "0c6301fd5083849d6e74be013e807cf7bf1cfff8e901177275b8173963a4cc8d"
      },
      {
        "index": 280,
        "tag": "0280_gigantic_spyke",
        "path": "0280_gigantic_spyke.sql",
        "sha256": "f2b72308996fcdff89990695cf840385ebbd434573e572e9f3f45d2d3b2dafcf"
      },
      {
        "index": 281,
        "tag": "0281_melodic_sister_grimm",
        "path": "0281_melodic_sister_grimm.sql",
        "sha256": "c69931263fcd2a17604881976002d3b2ce63d51c8264da4033ca04edcce0b8a7"
      },
      {
        "index": 282,
        "tag": "0282_content_access_receipt_immutability",
        "path": "0282_content_access_receipt_immutability.sql",
        // The new repository's initial commit adds a temporary TRIGGER grant
        // around creation and revokes it afterward; the old-repository hash
        // was copied into this test unchanged. No migration is edited here.
        "sha256": "c9d57e7399b6b071b21efbd22a1dc47f0e219830eab10103efd0fb0b6bded3ca"
      },
      {
        "index": 283,
        "tag": "0283_long_speed",
        "path": "0283_long_speed.sql",
        "sha256": "3da5958212ad7124bdd11c77cce537ff6f99fd4f64057eef810d7c78f540bea2"
      }
    ]);
    expect(inventory.migrations.every((migration) => !migration.path.startsWith("/")))
      .toBe(true);
    expect(inventory.migrations.slice(391).map(({ path, sha256 }) => ({ path, sha256 }))).toEqual([
      { path: "0391_memory_review_receipt_write_authority.sql", sha256: "1465d7c93e205323d6b61306a9d99e0b32f120930edb7b4661ebbc695d01da77" },
      { path: "0392_flaky_spencer_smythe.sql", sha256: "22ffc8f0d9fc59c6c63386f395b240dd874d75c90f6f0adb783ee03e7427de56" },
      { path: "0393_past_shocker.sql", sha256: "4129a4432c0e224827f8034921544dbc9faff127ebfbf676646c2f80e2b60007" },
      { path: "0394_absurd_young_avengers.sql", sha256: "978a13f89a637a05ea1fbb05f83085c11038b5dbc7a6c88d327454bcce13574a" },
      { path: "0395_big_blizzard.sql", sha256: "02184ee600e44d98c3703a97f0e91a458b82e52b56ab38d5f47690d73c2edc6c" },
      { path: "0396_wise_apocalypse.sql", sha256: "ef342a61cec17bcd8ee32f3ef0c72b75e75ec0a8dd2a9541f12ccb394b97bac3" },
      { path: "0397_dry_mikhail_rasputin.sql", sha256: "0fcac8081329c323f78be0c225db20694779c3154072faef91993c0640a9dcd5" },
      { path: "0398_tricky_leper_queen.sql", sha256: "f0bf750a6bfd9799b2200dc9fb6b7648a7bf0b00a58cf765d3c430f79bf771b2" },
      { path: "0399_thick_madame_masque.sql", sha256: "54e24cdc36fab0174054e43552849cd9022c8aaba78ba190ca1b0e3a572b7932" },
      { path: "0400_curious_professor_monster.sql", sha256: "37b81025441248afda5aee03369737d8774774b6141334a3260683b4c0db1468" },
      { path: "0401_fearless_giant_girl.sql", sha256: "c7017122e7825da9754778c73985182b1d2deccf69495a96bf18421fa5a0ed81" },
      { path: "0402_romantic_frightful_four.sql", sha256: "b3e4a9df3482257f8e6453a5de512411bbbb1538e667400a56c2924f84908323" },
      { path: "0403_brainy_puppet_master.sql", sha256: "85bd41418f7a63dfd9a6868e7bd281057940ccbfa076da8e177ce2c7a86368da" },
      { path: "0404_volatile_zarek.sql", sha256: "2f1ad58822fa6f074847fcfb4bae82e94a696aba0129d81913b76591b9fca5c9" },
      { path: "0405_opposite_wildside.sql", sha256: "c5ddecc3fccad46b2c116121685ceff17177920a3c73b1608384b781db988dff" },
      { path: "0406_spooky_the_captain.sql", sha256: "5c557fcd02130d87c7f5083dc9242d72055f8aaf9f58774688c935b2b77fb21e" },
      { path: "0407_journal_extraction_recovery_inputs.sql", sha256: "caabba2a07efaa757abcec4477aa67d4862c088076d44f81e52ce01f81b1c430" },
      { path: "0408_journal_input_evidence_hold.sql", sha256: "476b9baaa170277c5317178812df683ad483478e82e37e890fbd1f7d771161d4" },
      { path: "0409_reflection_fresh_assessment.sql", sha256: "c8155edb09010d00e1d2c700714dc7f7d71a2eecfae91f422a872e6bde78e994" },
      { path: "0410_reflection_exact_proof_owner.sql", sha256: "958a3dbc9ea95e3f5f2c0b400305bd84e23b38a03e5af00d02b33719fa4dc413" },
      { path: "0411_reflection_proof_waiters.sql", sha256: "61c6917e6bab2a6ee15715b8b08fd59e304bbf7bd89a7ba4eb3c79748d0e3548" },
      { path: "0412_memory_review_disabled_owner_retirement.sql", sha256: "8d3e51873c9a01c4c2f2f3ac7254f0dc2ef05eb1b44504e1c977f19ca3f3f18c" },
      { path: "0413_guard_disabled_owner_retirement.sql", sha256: "d3334930cf6466f3f483c929f0cd79bbdc3777eed5f3bc20c3bb8e60eef32cac" },
      { path: "0414_journal_disabled_owner_retirement.sql", sha256: "3286149b067aecfcbb9aab0f1acea4f275ffcca453c520a5668baf0068c68eb6" },
      { path: "0415_guard_journal_disabled_owner_retirement.sql", sha256: "567aa6d85a46ec32e593b668b0327f033c09795e60733020b13b5a1d31126710" },
      { path: "0416_reflection_summary_recovery.sql", sha256: "206e7108a7759a94a699226d3dc357ff8f6dd949fa6edbc460989da336971ccb" },
      { path: "0417_fence_owner_retirement_during_upgrade.sql", sha256: "73025f62bd28734a64431f3d64a1b664553d2e798960a7b0d145bbeac8f69eba" },
      { path: "0418_guard_retired_memory_source_replay.sql", sha256: "eace9866f463d11d8cd0da44af626350dad694ed5cf8eebf7a4a346c847884c6" },
      { path: "0419_journal_owner_retirement_aware_requests.sql", sha256: "66d7ddea515ce92cf68cca26908194baafcd95685f9552b42032c8dd96c89694" },
      { path: "0420_preserve_journal_membership_during_upgrade.sql", sha256: "4269433c0616ee5b3c5adabbfeb2462a9fe61197a7c313396029b2fd4fdb42bb" },
      { path: "0421_restore_memory_retirement_history.sql", sha256: "2297122108eb32e0ff9a9267ee281459a823c053191133075a93b76aa8c19d63" },
      { path: "0422_reflection_disabled_owner_wait.sql", sha256: "6364a24fde99233addf5fede8fe526d0af803da649bdad575251b4c18091c27a" },
      { path: "0423_journal_isolated_events.sql", sha256: "dc9f43c6c3b25ec830d2f6d1487d5b9fd43444c50076b54bcc06514dff18c1f3" },
      { path: "0424_journal_isolation_access.sql", sha256: "ffa209fbfc394c6adf11c9617a3987bd89357667f6a171be9198fa92c6ec9003" },
      { path: "0425_narrowed_organizer_question.sql", sha256: "b794310bcc05b9b34aed5a2fa84e8f98364140e0bb0ce9649f4df09f0e510596" },
      { path: "0426_reflection_authority_cutoffs.sql", sha256: "f70b6cd046bc9f6146a7cceb3f31642839416a18e87ca05838a11257f2fae911" },
      { path: "0427_reflection_attachment_check.sql", sha256: "2b2e85a1be74834b48c3535220bddee8eae9eabf42879a618efc71d4970ebf3e" },
      { path: "0428_reflection_recovery_progress.sql", sha256: "8faf623f474003f77f1a96185833182cb676d77a4e4b0529c9ecfab31209e97f" },
      { path: "0429_reflection_source_checks.sql", sha256: "c48703ab1d68470a0025b5fb90f3a3ecc350b13b70a4dcc2be3f908605c95f57" },
      { path: "0430_reflection_attachment_wake.sql", sha256: "c8dbb25f900b517d608ea2d4a0e6ed045ac76ba355bc0543537586f0036667fb" },
      { path: "0431_reflection_cutoff_protocol.sql", sha256: "1085cba11c185cc852393411a9edb620f0959d5af01993d6c936453d096680f3" },
      { path: "0432_reflection_journal_audiences.sql", sha256: "bb9a3a6266a1d75a1583cd67ae3fb95eb88ae494db1a8338be8abcea1c140324" },
      { path: "0433_slimy_mysterio.sql", sha256: "2018cbeef362b2e8d255869360e263c64b560ea10a395692e1f3121542848125" },
      { path: "0434_journal_message_boundaries.sql", sha256: "03e91fe38566a1465cb73b16341f0461e24344af9d9f8ffc99894910c82b5d84" },
      { path: "0435_journal_recovery_fences.sql", sha256: "5dc4588ba255bb0f8bce33d86217ca7250671f0dc48e41bc201ae33994cbc78e" },
    ]);

    const comparison = compareSchemaAndMigrationInventory(
      inventoryDrizzleSchema(nautiloSchema),
      inventory,
    );
    expect(comparison).toEqual({
      missingTablesInMigration: [],
      missingTablesInSchema: [],
      missingInMigration: [],
      missingInSchema: [],
      columnMismatches: [],
      constraintMismatches: [],
    });
  });

  test("pins the immutable Task migration tail without a DB", () => {
    const directory = resolve(import.meta.dir, "../../../db/src/migrations");
    const inventory = inventoryMigrationTree(directory);

    expect(IMMUTABLE_TASK_MIGRATION_MANIFEST).toHaveLength(19);
    expect(inventory.migrations.slice(362, 381).map((migration) => ({
      path: migration.path,
      sha256: migration.sha256,
    }))).toEqual([...IMMUTABLE_TASK_MIGRATION_MANIFEST]);
    expect(inventory.migrations[380]).toEqual({
      index: 380,
      tag: "0380_loud_beast",
      path: "0380_loud_beast.sql",
      sha256: "5287a3fcc6e4c48cab14cd4a1c69951360469dfe1132ff2f756e2fe4aa3b7234",
    });
  });

  test("pins the immutable external-operator migration tail without a DB", () => {
    const directory = resolve(import.meta.dir, "../../../db/src/migrations");
    const inventory = inventoryMigrationTree(directory);

    expect(IMMUTABLE_EXTERNAL_OPERATOR_MIGRATION_MANIFEST).toHaveLength(5);
    expect(inventory.migrations.slice(381, 386).map((migration) => ({
      path: migration.path,
      sha256: migration.sha256,
    }))).toEqual([...IMMUTABLE_EXTERNAL_OPERATOR_MIGRATION_MANIFEST]);
    expect(inventory.migrations[385]).toMatchObject({
      index: 385,
      tag: "0385_operator_control_archive_cascade",
    });
  });

  test("pins the Memory recovery, failure-vocabulary, and privilege migrations without a DB", () => {
    const directory = resolve(import.meta.dir, "../../../db/src/migrations");
    const inventory = inventoryMigrationTree(directory);

    expect(inventory.migrations.slice(387, 390).map((migration) => ({
      path: migration.path,
      sha256: migration.sha256,
    }))).toEqual([...IMMUTABLE_MEMORY_RECOVERY_MIGRATION_MANIFEST]);
  });

  test("pins the protected Task wake-continuation FK permission without a DB", () => {
    const directory = resolve(import.meta.dir, "../../../db/src/migrations");
    const inventory = inventoryMigrationTree(directory);

    expect(inventory.migrations[390]).toMatchObject({
      index: 390,
      tag: "0390_protected_task_wake_continuation_fk_permissions",
      ...IMMUTABLE_WAKE_FK_PERMISSION_MIGRATION,
    });
  });

  test("allows intentionally missing intermediate snapshots and paths containing spaces", () => {
    const directory = temporaryMigrationTree("snapshot gaps");
    writeJournal(directory, [
      { idx: 0, tag: "0000_first", when: 20 },
      { idx: 1, tag: "0001_second", when: 10 },
    ]);
    writeFileSync(resolve(directory, "0000_first.sql"), 'CREATE TABLE "alpha" ("id" text);\n');
    writeFileSync(resolve(directory, "0001_second.sql"), 'ALTER TABLE "alpha" ADD COLUMN "body" text;\n');
    writeSnapshot(directory, 1, {
      "public.alpha": [
        { name: "id", type: "text" },
        { name: "body", type: "text" },
      ],
    });

    const first = inventoryMigrationTree(directory);
    const second = inventoryMigrationTree(directory);

    expect(first).toEqual(second);
    expect(first.missingSnapshotIndices).toEqual([0]);
    expect(first.currentColumns.map((column) => column.locator)).toEqual([
      "public.alpha.body",
      "public.alpha.id",
    ]);
    expect(first.currentTables).toEqual([{
      id: "db.public.alpha",
      surface: "db",
      locator: "public.alpha",
      schema: "public",
      name: "alpha",
    }]);
    expect(JSON.stringify(first)).not.toContain(directory);
  });

  test("rejects journal/SQL drift, non-contiguous indices, and a missing tail snapshot", () => {
    const missingSql = temporaryMigrationTree("missing sql");
    writeJournal(missingSql, [{ idx: 0, tag: "0000_missing" }]);
    writeSnapshot(missingSql, 0, {});
    expect(() => inventoryMigrationTree(missingSql)).toThrow(
      "Journal tag has no matching SQL file: 0000_missing",
    );

    const unjournaled = temporaryMigrationTree("unjournaled sql");
    writeJournal(unjournaled, [{ idx: 0, tag: "0000_known" }]);
    writeFileSync(resolve(unjournaled, "0000_known.sql"), "-- known\n");
    writeFileSync(resolve(unjournaled, "0001_unknown.sql"), "-- unknown\n");
    writeSnapshot(unjournaled, 0, {});
    expect(() => inventoryMigrationTree(unjournaled)).toThrow(
      "SQL file has no matching journal entry: 0001_unknown.sql",
    );

    const indexGap = temporaryMigrationTree("index gap");
    writeJournal(indexGap, [
      { idx: 0, tag: "0000_first" },
      { idx: 2, tag: "0002_third" },
    ]);
    writeFileSync(resolve(indexGap, "0000_first.sql"), "-- first\n");
    writeFileSync(resolve(indexGap, "0002_third.sql"), "-- third\n");
    writeSnapshot(indexGap, 2, {});
    expect(() => inventoryMigrationTree(indexGap)).toThrow(
      "Migration journal indices must be contiguous from zero",
    );

    const missingTail = temporaryMigrationTree("missing tail snapshot");
    writeJournal(missingTail, [
      { idx: 0, tag: "0000_first" },
      { idx: 1, tag: "0001_second" },
    ]);
    writeFileSync(resolve(missingTail, "0000_first.sql"), "-- first\n");
    writeFileSync(resolve(missingTail, "0001_second.sql"), "-- second\n");
    writeSnapshot(missingTail, 0, {});
    expect(() => inventoryMigrationTree(missingTail)).toThrow(
      "Latest migration index 1 has no generated tail snapshot",
    );

    const duplicatePrimaryKey = temporaryMigrationTree("duplicate primary key");
    writeJournal(duplicatePrimaryKey, [{ idx: 0, tag: "0000_duplicate" }]);
    writeFileSync(resolve(duplicatePrimaryKey, "0000_duplicate.sql"), "-- duplicate\n");
    writeSnapshot(duplicatePrimaryKey, 0, {
      "public.duplicate": [{
        name: "id",
        type: "uuid",
        primaryKey: true,
      }],
    }, {
      "public.duplicate": {
        compositePrimaryKeys: {
          duplicate_id_pk: {
            name: "duplicate_id_pk",
            columns: ["id"],
          },
        },
      },
    });
    expect(() => inventoryMigrationTree(duplicatePrimaryKey)).toThrow(
      "Duplicate migration constraint locators: public.duplicate#primary_key",
    );
  });

  test("distinguishes historical create/drop events from the current migrated state", () => {
    const directory = temporaryMigrationTree("historical ddl");
    writeJournal(directory, [
      { idx: 0, tag: "0000_create" },
      { idx: 1, tag: "0001_drop" },
    ]);
    writeFileSync(
      resolve(directory, "0000_create.sql"),
      'CREATE TABLE IF NOT EXISTS "temporary_data" ("secret" text);\n',
    );
    writeFileSync(
      resolve(directory, "0001_drop.sql"),
      'DROP TABLE IF EXISTS "temporary_data";\n',
    );
    writeSnapshot(directory, 1, {});

    const inventory = inventoryMigrationTree(directory);
    expect(inventory.historicalCreatedTables).toEqual(["public.temporary_data"]);
    expect(inventory.historicalDroppedTables).toEqual(["public.temporary_data"]);
    expect(inventory.currentTables).toEqual([]);
    expect(inventory.currentColumns).toEqual([]);
  });

  test("detects table drift even when neither side has columns", () => {
    const directory = temporaryMigrationTree("table only drift");
    writeJournal(directory, [{ idx: 0, tag: "0000_create" }]);
    writeFileSync(
      resolve(directory, "0000_create.sql"),
      'CREATE TABLE "migration_only" ();\n',
    );
    writeSnapshot(directory, 0, {
      "public.migration_only": [],
    });

    const comparison = compareSchemaAndMigrationInventory(
      inventoryDrizzleSchema({
        schemaOnly: pgTable("schema_only", {}),
      }),
      inventoryMigrationTree(directory),
    );

    expect(comparison).toEqual({
      missingTablesInMigration: ["public.schema_only"],
      missingTablesInSchema: ["public.migration_only"],
      missingInMigration: [],
      missingInSchema: [],
      columnMismatches: [],
      constraintMismatches: [],
    });
  });

  test("detects sql type, nullability, and generated-column drift", () => {
    const directory = temporaryMigrationTree("column semantic drift");
    writeJournal(directory, [{ idx: 0, tag: "0000_create" }]);
    writeFileSync(
      resolve(directory, "0000_create.sql"),
      'CREATE TABLE "documents" ("body" varchar(64));\n',
    );
    writeSnapshot(directory, 0, {
      "public.documents": [{
        name: "body",
        type: "varchar(64)",
        notNull: false,
        generated: { as: "lower(body)", type: "stored" },
      }],
    });

    const comparison = compareSchemaAndMigrationInventory(
      inventoryDrizzleSchema({
        documents: pgTable("documents", {
          body: text("body").notNull(),
        }),
      }),
      inventoryMigrationTree(directory),
    );

    expect(comparison.columnMismatches).toEqual([{
      locator: "public.documents.body",
      schema: {
        sqlType: "text",
        notNull: true,
        generated: false,
        defaultSql: null,
        primaryKey: false,
      },
      migration: {
        sqlType: "varchar(64)",
        notNull: false,
        generated: true,
        defaultSql: null,
        primaryKey: false,
      },
    }]);
  });

  test("detects defaults, primary keys, uniqueness, and foreign-key semantic drift", () => {
    const directory = temporaryMigrationTree("constraint semantic drift");
    writeJournal(directory, [{ idx: 0, tag: "0000_create" }]);
    writeFileSync(resolve(directory, "0000_create.sql"), "-- fixture\n");
    writeSnapshot(directory, 0, {
      "public.parents": [{
        name: "id",
        type: "uuid",
        notNull: true,
        primaryKey: false,
      }],
      "public.children": [
        {
          name: "id",
          type: "uuid",
          notNull: true,
          primaryKey: false,
          default: "gen_random_uuid()",
        },
        {
          name: "parent_id",
          type: "uuid",
          notNull: true,
        },
        {
          name: "tenant_id",
          type: "uuid",
          notNull: true,
        },
        {
          name: "slug",
          type: "text",
          notNull: true,
          default: "'migration-default'",
        },
      ],
    }, {
      "public.children": {
        compositePrimaryKeys: {
          children_id_tenant_id_pk: {
            name: "children_id_tenant_id_pk",
            columns: ["tenant_id", "id"],
          },
        },
        uniqueConstraints: {
          children_slug_unique: {
            name: "children_slug_unique",
            columns: ["tenant_id", "slug"],
            nullsNotDistinct: false,
          },
        },
        indexes: {
          children_parent_id_unique: {
            name: "children_parent_id_unique",
            columns: [{
              expression: "slug",
              isExpression: false,
              asc: true,
              nulls: "last",
            }],
            isUnique: true,
            method: "btree",
            concurrently: false,
            with: {},
          },
        },
        foreignKeys: {
          children_parent_id_parents_id_fk: {
            name: "children_parent_id_parents_id_fk",
            tableFrom: "children",
            tableTo: "parents",
            columnsFrom: ["parent_id"],
            columnsTo: ["id"],
            onDelete: "restrict",
            onUpdate: "no action",
          },
        },
      },
    });

    const parents = pgTable("parents", {
      id: uuid("id").primaryKey(),
    });
    const children = pgTable("children", {
      id: uuid("id").defaultRandom().notNull(),
      parentId: uuid("parent_id").notNull().references(
        () => parents.id,
        { onDelete: "cascade" },
      ),
      tenantId: uuid("tenant_id").notNull(),
      slug: text("slug").notNull().default("schema-default"),
    }, (table) => [
      primaryKey({
        name: "children_id_tenant_id_pk",
        columns: [table.id, table.tenantId],
      }),
      unique("children_slug_unique").on(table.slug),
      uniqueIndex("children_parent_id_unique").on(table.parentId),
    ]);

    const comparison = compareSchemaAndMigrationInventory(
      inventoryDrizzleSchema({ parents, children }),
      inventoryMigrationTree(directory),
    );

    expect(comparison.columnMismatches.map((item) => item.locator)).toEqual([
      "public.children.slug",
      "public.parents.id",
    ]);
    expect(comparison.columnMismatches).toContainEqual({
      locator: "public.children.slug",
      schema: {
        sqlType: "text",
        notNull: true,
        generated: false,
        defaultSql: "'schema-default'",
        primaryKey: false,
      },
      migration: {
        sqlType: "text",
        notNull: true,
        generated: false,
        defaultSql: "'migration-default'",
        primaryKey: false,
      },
    });
    expect(comparison.constraintMismatches.map((item) => item.locator)).toEqual([
      "public.children#foreign_key:children_parent_id_parents_id_fk",
      "public.children#primary_key",
      "public.children#unique_constraint:children_slug_unique",
      "public.children#unique_index:children_parent_id_unique",
      "public.parents#primary_key",
    ]);
  });
});
