use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use sequelei_desktop::{
    get_execution_plan_with_executor, parse_showplan_xml, ExecutionPlanError, QueryResult,
    SqlConnectionError, SqlExecutor, SqlValue,
};

const SAMPLE_SHOWPLAN_XML: &str = r#"<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan">
  <BatchSequence>
    <Batch>
      <Statements>
        <StmtSimple StatementText="select * from dbo.Clientes">
          <QueryPlan>
            <MissingIndexes>
              <MissingIndexGroup Impact="78.4">
                <MissingIndex Database="[SequeleiDev]" Schema="[dbo]" Table="[Clientes]">
                  <ColumnGroup Usage="EQUALITY">
                    <Column Name="[Email]" ColumnId="3" />
                  </ColumnGroup>
                </MissingIndex>
              </MissingIndexGroup>
            </MissingIndexes>
            <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="250" EstimatedCPU="0.005" EstimatedIO="0.000" EstimatedTotalSubtreeCost="0.505">
              <NestedLoops>
                <RelOp NodeId="1" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="10000" EstimatedCPU="0.050" EstimatedIO="0.350" EstimatedTotalSubtreeCost="0.400">
                  <IndexScan>
                    <Object Database="[SequeleiDev]" Schema="[dbo]" Table="[Clientes]" Index="[PK_Clientes]" />
                  </IndexScan>
                </RelOp>
                <RelOp NodeId="2" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="250" EstimatedCPU="0.020" EstimatedIO="0.080" EstimatedTotalSubtreeCost="0.100">
                  <IndexScan>
                    <Object Database="[SequeleiDev]" Schema="[dbo]" Table="[Pedidos]" Index="[IX_Pedidos_Cliente]" />
                  </IndexScan>
                </RelOp>
              </NestedLoops>
            </RelOp>
          </QueryPlan>
        </StmtSimple>
      </Statements>
    </Batch>
  </BatchSequence>
</ShowPlanXML>"#;

struct RecordingShowplanExecutor {
    commands: Arc<Mutex<Vec<String>>>,
    xml_to_return: String,
    fail_query: bool,
}

#[async_trait]
impl SqlExecutor for RecordingShowplanExecutor {
    async fn execute(&mut self, sql: &str) -> Result<QueryResult, SqlConnectionError> {
        self.commands.lock().unwrap().push(sql.to_string());

        if sql.eq_ignore_ascii_case("set showplan_xml on")
            || sql.eq_ignore_ascii_case("set showplan_xml off")
        {
            return Ok(QueryResult {
                columns: vec![],
                rows: vec![],
                rows_affected: 0,
                truncated: false,
            });
        }

        if self.fail_query {
            return Err(SqlConnectionError::Pool("erro simulado no SQL".to_string()));
        }

        Ok(QueryResult {
            columns: vec!["Microsoft SQL Server 2005 XML Showplan".to_string()],
            rows: vec![vec![SqlValue::Text(self.xml_to_return.clone())]],
            rows_affected: 1,
            truncated: false,
        })
    }
}

#[tokio::test]
async fn get_execution_plan_enables_and_disables_showplan_xml_and_parses_plan() {
    let commands = Arc::new(Mutex::new(Vec::new()));
    let mut executor = RecordingShowplanExecutor {
        commands: Arc::clone(&commands),
        xml_to_return: SAMPLE_SHOWPLAN_XML.to_string(),
        fail_query: false,
    };

    let plan = get_execution_plan_with_executor(&mut executor, "select * from dbo.Clientes")
        .await
        .expect("plano deve ser retornado e parseado");

    let executed = commands.lock().unwrap().clone();
    assert_eq!(
        executed,
        vec![
            "set showplan_xml on",
            "select * from dbo.Clientes",
            "set showplan_xml off"
        ]
    );

    assert!(plan.raw_xml.contains("<ShowPlanXML"));
    assert_eq!(plan.operators.len(), 3);
    assert!((plan.total_cost - 0.505).abs() < 1e-6);

    // Operador 1 (Clustered Index Scan) tem self_cost = 0.400 / 0.505 = 79.2% (> 30%)
    let scan = &plan.operators[1];
    assert_eq!(scan.node_id, 1);
    assert_eq!(scan.physical_op, "Clustered Index Scan");
    assert!(scan.description.contains("[dbo].[Clientes]"));
    assert!(scan.description.contains("[PK_Clientes]"));
    assert!(scan.cost_percent > 30.0);
    assert!(scan.is_expensive);

    // Operador 2 (Index Seek) tem self_cost = 0.100 / 0.505 = 19.8% (<= 30%)
    let seek = &plan.operators[2];
    assert_eq!(seek.physical_op, "Index Seek");
    assert!(seek.cost_percent < 30.0);
    assert!(!seek.is_expensive);

    // Sugestão de índice extraída de <MissingIndex>
    assert_eq!(plan.index_suggestions.len(), 1);
    assert!(plan.index_suggestions[0].contains("[dbo].[Clientes]"));
    assert!(plan.index_suggestions[0].contains("[Email]"));
}

#[tokio::test]
async fn get_execution_plan_always_turns_showplan_off_even_on_query_error() {
    let commands = Arc::new(Mutex::new(Vec::new()));
    let mut executor = RecordingShowplanExecutor {
        commands: Arc::clone(&commands),
        xml_to_return: String::new(),
        fail_query: true,
    };

    let err = get_execution_plan_with_executor(&mut executor, "select * from dbo.NaoExiste")
        .await
        .expect_err("falha da query deve ser propagada");

    assert!(matches!(err, ExecutionPlanError::Sql(_)));

    let executed = commands.lock().unwrap().clone();
    assert_eq!(
        executed,
        vec![
            "set showplan_xml on",
            "select * from dbo.NaoExiste",
            "set showplan_xml off"
        ]
    );
}

#[test]
fn parse_showplan_xml_rejects_invalid_xml_with_typed_error() {
    let err = parse_showplan_xml("not xml at all").expect_err("deve rejeitar XML inválido");
    assert!(matches!(err, ExecutionPlanError::InvalidXml(_)));

    let missing_ops = parse_showplan_xml("<ShowPlanXML></ShowPlanXML>")
        .expect_err("deve exigir ao menos um RelOp");
    assert!(matches!(missing_ops, ExecutionPlanError::InvalidXml(_)));
}

#[test]
fn parse_showplan_xml_generates_heuristic_suggestion_for_expensive_table_scan() {
    let xml = r#"<ShowPlanXML>
      <RelOp NodeId="0" PhysicalOp="Table Scan" LogicalOp="Table Scan" EstimateRows="50000" EstimatedTotalSubtreeCost="1.25">
        <TableScan><Object Schema="[dbo]" Table="[Pedidos]" /></TableScan>
      </RelOp>
    </ShowPlanXML>"#;

    let plan = parse_showplan_xml(xml).expect("parser deve aceitar plano mínimo");
    assert_eq!(plan.operators.len(), 1);
    assert!(plan.operators[0].is_expensive);
    assert_eq!(plan.operators[0].cost_percent, 100.0);
    assert_eq!(plan.index_suggestions.len(), 1);
    assert!(plan.index_suggestions[0].contains("[dbo].[Pedidos]"));
}

#[tokio::test]
async fn get_execution_plan_rejects_showplan_directives_and_multi_batch_sql() {
    let commands = Arc::new(Mutex::new(Vec::new()));
    let mut executor = RecordingShowplanExecutor {
        commands: Arc::clone(&commands),
        xml_to_return: SAMPLE_SHOWPLAN_XML.to_string(),
        fail_query: false,
    };

    let showplan_off = get_execution_plan_with_executor(
        &mut executor,
        "SET SHOWPLAN_XML OFF; DROP TABLE dbo.Clientes;",
    )
    .await
    .expect_err("deve rejeitar SET SHOWPLAN_XML OFF");
    assert!(matches!(showplan_off, ExecutionPlanError::UnsafeSql(_)));

    let multi_batch = get_execution_plan_with_executor(
        &mut executor,
        "select 1\nGO\ndelete from dbo.Clientes",
    )
    .await
    .expect_err("deve rejeitar múltiplos batches com GO");
    assert!(matches!(multi_batch, ExecutionPlanError::UnsafeSql(_)));

    let multi_stmt = get_execution_plan_with_executor(
        &mut executor,
        "select 1; delete from dbo.Clientes",
    )
    .await
    .expect_err("deve rejeitar múltiplas instruções separadas por ';'");
    assert!(matches!(multi_stmt, ExecutionPlanError::UnsafeSql(_)));

    assert!(
        commands.lock().unwrap().is_empty(),
        "nenhum comando deve ser enviado ao SQL Server quando o SQL for rejeitado"
    );
}
