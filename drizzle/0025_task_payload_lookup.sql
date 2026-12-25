CREATE INDEX "idx_task_queue_payload_id" ON "saas_task_queue" USING btree ("queue",md5("payload"->>'id'),"status");
