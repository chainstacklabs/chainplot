// Only the pieces the viewer actually renders. Importing the `echarts`
// barrel instead pulls in every chart type and costs ~1.1 MB.
import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import {
  GridComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

echarts.use([
  BarChart,
  LineChart,
  GridComponent,
  TooltipComponent,
  CanvasRenderer,
]);

export const init = echarts.init;
