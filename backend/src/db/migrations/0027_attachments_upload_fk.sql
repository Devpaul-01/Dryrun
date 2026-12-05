-- PF-09: deleting an upload (user delete, purge job) used to fail on session_message_attachments.upload_id
-- (no delete action) and the failure was swallowed. The link row goes with the file; the FK also gets the
-- index it was missing so the check on delete is not a table scan.
alter table session_message_attachments drop constraint if exists session_message_attachments_upload_id_fkey;
alter table session_message_attachments
  add constraint session_message_attachments_upload_id_fkey
  foreign key (upload_id) references uploads(id) on delete cascade;
create index if not exists session_message_attachments_upload_idx on session_message_attachments (upload_id);
