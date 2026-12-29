# Pipeline presets (removed)

Generate-tab recipes (`clips` / `social` / `vsl` / …) and `pipeline_apply_preset` / `pipeline_list_presets` are gone.

Author groups directly (`pipeline_create` → `pipeline_set_template_group` / `pipeline_set_generate_section`). Post-generate behavior is **Publish → After videos**: if that is Leave in review, a clip goes out only when the user approves it, and do not call `queue_auto_schedule` unless they ask.

Read `action-editor://skills/publish-workflow` for groups, the merge table, and stay-a-row vs `pipeline_fork_row`. Clip workflows: `action-editor://skills/clip-pipeline`.
